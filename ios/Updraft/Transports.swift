// The two ways the iPhone reaches the Mac. Both carry the same messages:
//   Wi-Fi:     a WebSocket to Updraft on the same network (found with Bonjour).
//   Bluetooth: an encrypted Bluetooth LE L2CAP channel, relayed on the Mac to the
//              same server. Frames are 1 byte type (1 JSON, 2 JPEG, 3 close),
//              4 bytes big-endian length, then the payload.
import CoreBluetooth
import Foundation
import Network

enum LinkKind: String, Codable { case wifi, bluetooth }

protocol Transport: AnyObject {
    var kind: LinkKind { get }
    var onReady: (() -> Void)? { get set }
    var onText: ((Data) -> Void)? { get set }
    var onBinary: ((Data) -> Void)? { get set }
    var onFail: ((String) -> Void)? { get set }
    func start()
    func send(text: Data)
    func cancel()
}

// MARK: - Wi-Fi

final class WiFiTransport: Transport {
    let kind = LinkKind.wifi
    var onReady: (() -> Void)?
    var onText: ((Data) -> Void)?
    var onBinary: ((Data) -> Void)?
    var onFail: ((String) -> Void)?
    /// The address a Bonjour name resolved to, to remember for next time.
    var onResolved: ((String, UInt16) -> Void)?

    private let target: NWEndpoint
    private var fallback: (String, UInt16)?
    private var conn: NWConnection?
    private var probe: NWConnection?
    private var finished = false
    private let queue = DispatchQueue(label: "updraft.wifi")

    init(target: NWEndpoint, lastAddress: (String, UInt16)? = nil) {
        self.target = target
        self.fallback = lastAddress
    }

    func start() {
        // Don't wait forever for a Mac that isn't on this network.
        DispatchQueue.main.asyncAfter(deadline: .now() + 6) { [weak self] in
            guard let self, !self.finished, self.conn?.state != .ready else { return }
            self.fail("Your Mac isn't reachable on this Wi-Fi.")
        }
        if case .service = target { resolve() } else { open(target) }
    }

    // A Bonjour name is resolved to an address first, preferring IPv4.
    private func resolve() {
        let params = NWParameters.tcp
        if let ip = params.defaultProtocolStack.internetProtocol as? NWProtocolIP.Options { ip.version = .v4 }
        let p = NWConnection(to: target, using: params)
        probe = p
        p.stateUpdateHandler = { [weak self] st in
            DispatchQueue.main.async {
                guard let self, !self.finished else { return }
                switch st {
                case .ready:
                    let remote = p.currentPath?.remoteEndpoint
                    p.cancel()
                    if case let .hostPort(h, port)? = remote {
                        self.onResolved?(Self.hostString(h), port.rawValue)
                        self.open(.hostPort(host: h, port: port))
                    } else {
                        self.open(self.target)
                    }
                case .failed, .waiting:
                    p.cancel()
                    if let (h, port) = self.fallback {
                        self.fallback = nil
                        self.open(.hostPort(host: NWEndpoint.Host(h), port: NWEndpoint.Port(rawValue: port) ?? 47470))
                    } else {
                        self.fail("Your Mac isn't reachable on this Wi-Fi.")
                    }
                default: break
                }
            }
        }
        p.start(queue: queue)
    }

    static func hostString(_ h: NWEndpoint.Host) -> String {
        switch h {
        case .name(let n, _): return n
        case .ipv4(let a): return "\(a)"
        case .ipv6(let a): return "\(a)".components(separatedBy: "%").first ?? "\(a)"
        @unknown default: return "\(h)"
        }
    }

    private func open(_ endpoint: NWEndpoint) {
        // The WebSocket handshake needs a URL, so an address becomes ws://host:port/.
        var ep = endpoint
        if case let .hostPort(h, p) = endpoint {
            let hs = Self.hostString(h)
            if let url = URL(string: "ws://\(hs.contains(":") ? "[\(hs)]" : hs):\(p.rawValue)/") { ep = .url(url) }
        }
        let params = NWParameters.tcp
        let ws = NWProtocolWebSocket.Options()
        ws.autoReplyPing = true
        ws.maximumMessageSize = 16 * 1024 * 1024
        params.defaultProtocolStack.applicationProtocols.insert(ws, at: 0)
        let c = NWConnection(to: ep, using: params)
        conn = c
        c.stateUpdateHandler = { [weak self] st in
            DispatchQueue.main.async {
                guard let self, !self.finished else { return }
                switch st {
                case .ready:
                    self.onReady?()
                    self.receive(c)
                case .failed(let e): self.fail("Lost the Wi-Fi connection (\(e.localizedDescription)).")
                case .waiting(let e): self.fail("Waiting for your Mac (\(e.localizedDescription)).")
                default: break
                }
            }
        }
        c.start(queue: queue)
    }

    private func receive(_ c: NWConnection) {
        c.receiveMessage { [weak self] data, context, _, error in
            guard let self else { return }
            if error != nil {
                DispatchQueue.main.async { self.fail("Lost the Wi-Fi connection.") }
                return
            }
            if let data, let meta = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata {
                switch meta.opcode {
                case .binary: DispatchQueue.main.async { if !self.finished { self.onBinary?(data) } }
                case .text: DispatchQueue.main.async { if !self.finished { self.onText?(data) } }
                case .close:
                    DispatchQueue.main.async { self.fail("Your Mac closed the connection.") }
                    return
                default: break
                }
            }
            self.receive(c)
        }
    }

    func send(text: Data) {
        let meta = NWProtocolWebSocket.Metadata(opcode: .text)
        conn?.send(content: text, contentContext: NWConnection.ContentContext(identifier: "m", metadata: [meta]), isComplete: true, completion: .contentProcessed { _ in })
    }

    private func fail(_ why: String) {
        guard !finished else { return }
        finished = true
        conn?.cancel()
        probe?.cancel()
        onFail?(why)
    }

    func cancel() {
        finished = true
        conn?.cancel()
        probe?.cancel()
    }
}

// MARK: - Bluetooth

enum UpdraftBLE {
    static let service = CBUUID(string: "6B1E4C9A-2D7F-4E8B-9C1A-5F3D2E7B8A10")
    static let psm = CBUUID(string: "6B1E4C9A-2D7F-4E8B-9C1A-5F3D2E7B8A11")

    static func displayName(_ advertised: String?) -> String {
        let n = advertised ?? "Mac"
        return n.hasPrefix("Updraft on ") ? String(n.dropFirst("Updraft on ".count)) : n
    }
}

/// Lists nearby Macs advertising Updraft over Bluetooth.
final class BluetoothFinder: NSObject, ObservableObject, CBCentralManagerDelegate {
    struct Found: Identifiable, Hashable { let id: UUID; let name: String }
    @Published var macs: [Found] = []
    @Published var problem: String?
    private var central: CBCentralManager?

    func start() {
        if central == nil { central = CBCentralManager(delegate: self, queue: .main) }
        else if central?.state == .poweredOn { scan() }
    }

    func stop() { central?.stopScan() }

    private func scan() {
        central?.scanForPeripherals(withServices: [UpdraftBLE.service], options: [CBCentralManagerScanOptionAllowDuplicatesKey: false])
    }

    func centralManagerDidUpdateState(_ c: CBCentralManager) {
        switch c.state {
        case .poweredOn: problem = nil; scan()
        case .poweredOff: problem = "Bluetooth is off."
        case .unauthorized: problem = "Allow Bluetooth for Updraft in Settings to find your Mac nearby."
        case .unsupported: problem = "This device has no Bluetooth LE."
        default: break
        }
    }

    func centralManager(_ c: CBCentralManager, didDiscover p: CBPeripheral, advertisementData adv: [String: Any], rssi: NSNumber) {
        let name = UpdraftBLE.displayName(adv[CBAdvertisementDataLocalNameKey] as? String ?? p.name)
        if !macs.contains(where: { $0.id == p.identifier }) {
            macs.append(Found(id: p.identifier, name: name))
            macs.sort { $0.name < $1.name }
        }
    }
}

final class BluetoothTransport: NSObject, Transport, CBCentralManagerDelegate, CBPeripheralDelegate, StreamDelegate {
    let kind = LinkKind.bluetooth
    var onReady: (() -> Void)?
    var onText: ((Data) -> Void)?
    var onBinary: ((Data) -> Void)?
    var onFail: ((String) -> Void)?
    /// The Mac's Bluetooth identity, to reconnect straight to it next time.
    var onIdentified: ((UUID) -> Void)?

    private let targetId: UUID?
    private let targetName: String?
    private var central: CBCentralManager?
    private var peripheral: CBPeripheral?
    private var channel: CBL2CAPChannel?
    private var inBuf = Data()
    private var outBuf = Data()
    private var finished = false

    init(id: UUID?, name: String?) {
        targetId = id
        targetName = name
    }

    func start() {
        central = CBCentralManager(delegate: self, queue: .main)
        DispatchQueue.main.asyncAfter(deadline: .now() + 15) { [weak self] in
            guard let self, !self.finished, self.channel == nil else { return }
            self.fail("Can't find your Mac over Bluetooth. Keep your iPhone near it, and check that Phone is on in Updraft's Settings.")
        }
    }

    func centralManagerDidUpdateState(_ c: CBCentralManager) {
        switch c.state {
        case .poweredOn:
            if let id = targetId, let p = c.retrievePeripherals(withIdentifiers: [id]).first { connect(p) }
            else { c.scanForPeripherals(withServices: [UpdraftBLE.service]) }
        case .poweredOff: fail("Bluetooth is off.")
        case .unauthorized: fail("Allow Bluetooth for Updraft in Settings.")
        case .unsupported: fail("This device has no Bluetooth LE.")
        default: break
        }
    }

    func centralManager(_ c: CBCentralManager, didDiscover p: CBPeripheral, advertisementData adv: [String: Any], rssi: NSNumber) {
        let name = UpdraftBLE.displayName(adv[CBAdvertisementDataLocalNameKey] as? String ?? p.name)
        // A short advertised name may be cut off, so a prefix match is enough.
        if let want = targetName, !(want.hasPrefix(name) || name.hasPrefix(want)) { return }
        c.stopScan()
        connect(p)
    }

    private func connect(_ p: CBPeripheral) {
        peripheral = p
        p.delegate = self
        central?.connect(p)
    }

    func centralManager(_ c: CBCentralManager, didConnect p: CBPeripheral) {
        p.discoverServices([UpdraftBLE.service])
    }

    func centralManager(_ c: CBCentralManager, didFailToConnect p: CBPeripheral, error: Error?) {
        fail("Couldn't connect over Bluetooth (\(error?.localizedDescription ?? "unknown error")).")
    }

    func centralManager(_ c: CBCentralManager, didDisconnectPeripheral p: CBPeripheral, error: Error?) {
        fail("Lost the Bluetooth connection.")
    }

    func peripheral(_ p: CBPeripheral, didDiscoverServices error: Error?) {
        guard let s = p.services?.first(where: { $0.uuid == UpdraftBLE.service }) else { return fail("That Mac isn't running Updraft's phone link.") }
        p.discoverCharacteristics([UpdraftBLE.psm], for: s)
    }

    func peripheral(_ p: CBPeripheral, didDiscoverCharacteristicsFor s: CBService, error: Error?) {
        guard let ch = s.characteristics?.first(where: { $0.uuid == UpdraftBLE.psm }) else { return fail("That Mac isn't running Updraft's phone link.") }
        p.readValue(for: ch)
    }

    func peripheral(_ p: CBPeripheral, didUpdateValueFor ch: CBCharacteristic, error: Error?) {
        guard let v = ch.value, v.count >= 2 else { return fail("Couldn't read the Bluetooth channel from your Mac.") }
        let psm = CBL2CAPPSM(v[v.startIndex]) | (CBL2CAPPSM(v[v.startIndex + 1]) << 8)
        p.openL2CAPChannel(psm)
    }

    func peripheral(_ p: CBPeripheral, didOpen ch: CBL2CAPChannel?, error: Error?) {
        guard let ch, error == nil else { return fail("Couldn't open the Bluetooth channel (\(error?.localizedDescription ?? "unknown error")).") }
        channel = ch
        for s in [ch.inputStream as Stream, ch.outputStream as Stream] {
            s.delegate = self
            s.schedule(in: .main, forMode: .default)
            s.open()
        }
        onIdentified?(p.identifier)
        onReady?()
    }

    func stream(_ s: Stream, handle e: Stream.Event) {
        guard let ch = channel else { return }
        switch e {
        case .hasBytesAvailable where s === ch.inputStream: read(ch.inputStream)
        case .hasSpaceAvailable where s === ch.outputStream: flush()
        case .errorOccurred, .endEncountered: fail("Lost the Bluetooth connection.")
        default: break
        }
    }

    private func read(_ input: InputStream) {
        var chunk = [UInt8](repeating: 0, count: 8192)
        while input.hasBytesAvailable {
            let n = input.read(&chunk, maxLength: chunk.count)
            if n <= 0 { break }
            inBuf.append(contentsOf: chunk[0..<n])
        }
        while inBuf.count >= 5 {
            let s = inBuf.startIndex
            let type = inBuf[s]
            let len = inBuf[(s + 1)..<(s + 5)].reduce(0) { ($0 << 8) | Int($1) }
            guard inBuf.count >= 5 + len else { break }
            let payload = inBuf.subdata(in: (s + 5)..<(s + 5 + len))
            inBuf.removeFirst(5 + len)
            switch type {
            case 1: onText?(payload)
            case 2: onBinary?(payload)
            case 3: fail("Your Mac closed the connection."); return
            default: break
            }
        }
    }

    func send(text: Data) { enqueue(1, text) }

    private func enqueue(_ type: UInt8, _ payload: Data) {
        var len = UInt32(payload.count).bigEndian
        outBuf.append(type)
        outBuf.append(Data(bytes: &len, count: 4))
        outBuf.append(payload)
        flush()
    }

    private func flush() {
        guard let out = channel?.outputStream else { return }
        while out.hasSpaceAvailable && !outBuf.isEmpty {
            let n = outBuf.withUnsafeBytes { raw -> Int in
                out.write(raw.bindMemory(to: UInt8.self).baseAddress!, maxLength: min(raw.count, 4096))
            }
            if n <= 0 { break }
            outBuf.removeFirst(n)
        }
    }

    private func fail(_ why: String) {
        guard !finished else { return }
        teardown()
        onFail?(why)
    }

    func cancel() {
        guard !finished else { return }
        enqueue(3, Data())
        teardown()
    }

    private func teardown() {
        finished = true
        if let ch = channel {
            for s in [ch.inputStream as Stream, ch.outputStream as Stream] { s.close(); s.remove(from: .main, forMode: .default) }
        }
        channel = nil
        central?.stopScan()
        if let p = peripheral { central?.cancelPeripheralConnection(p) }
    }
}
