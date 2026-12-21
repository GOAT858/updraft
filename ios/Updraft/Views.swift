import Network
import SwiftUI

struct RootView: View {
    @AppStorage("consented") private var consented = false
    @StateObject private var link = MacLink()
    @State private var demo: MacLink?
    @State private var waitingLink: URL?

    var body: some View {
        Group {
            if !consented {
                IntroView {
                    consented = true
                    if let url = waitingLink { waitingLink = nil; link.pair(link: url) }
                }
            } else if let demo {
                SessionView(link: demo) { self.demo = nil }
            } else if link.isPaired {
                SessionView(link: link, onLeave: nil)
            } else {
                PairView(link: link) { demo = MacLink(demo: true) }
            }
        }
        .preferredColorScheme(.dark)
        .onAppear(perform: debugLaunch)
        // The QR code in the Mac's Connect iPhone window opens this link.
        .onOpenURL { url in
            demo = nil
            if consented { link.pair(link: url) } else { waitingLink = url }
        }
    }

    // Lets the simulator be driven from the command line while developing.
    private func debugLaunch() {
        #if DEBUG
        let d = UserDefaults.standard
        if d.bool(forKey: "UPDRAFT_CONSENTED") { consented = true }
        if d.bool(forKey: "UPDRAFT_DEMO") { demo = MacLink(demo: true) }
        if let host = d.string(forKey: "UPDRAFT_PAIR_HOST"), let code = d.string(forKey: "UPDRAFT_PAIR_CODE"), !link.isPaired {
            link.pair(host: host, port: UInt16(d.integer(forKey: "UPDRAFT_PAIR_PORT")), code: code)
        }
        if let s = d.string(forKey: "UPDRAFT_OPEN_URL"), let url = URL(string: s) { link.pair(link: url) }
        if let t = d.string(forKey: "UPDRAFT_SUBMIT") {
            DispatchQueue.main.asyncAfter(deadline: .now() + 4) { link.submit(t) }
        }
        #endif
    }
}

// MARK: - First run

struct IntroView: View {
    var onContinue: () -> Void

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                Image(systemName: "arrow.up.circle.fill")
                    .font(.system(size: 56))
                    .foregroundStyle(.orange.gradient)
                    .padding(.top, 40)
                Text("Control your Mac from your iPhone")
                    .font(.largeTitle.bold())
                Text("Say or type what you want. Updraft on your Mac does it, and you watch the screen live.")
                    .foregroundStyle(.secondary)
                VStack(alignment: .leading, spacing: 14) {
                    point("wifi", "Your iPhone talks only to your own Mac, over your Wi-Fi.")
                    point("sparkles", "To do the work, Updraft on your Mac sends screenshots of your Mac's screen and your request to the AI service you pick there (such as Anthropic's Claude or OpenAI's ChatGPT). Their privacy terms apply.")
                    point("mic", "Voice is turned into text by Apple speech recognition, on your iPhone when possible.")
                    point("hand.raised", "Claude asks you before it sends, deletes, buys or publishes anything.")
                }
                .padding(.vertical, 6)
                Button(action: onContinue) {
                    Text("Continue").font(.headline).frame(maxWidth: .infinity).padding(.vertical, 6)
                }
                .buttonStyle(.borderedProminent)
                .tint(.orange)
                Text("You'll need the free Updraft app running on your Mac.")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            .padding(24)
        }
    }

    private func point(_ icon: String, _ text: String) -> some View {
        HStack(alignment: .top, spacing: 12) {
            Image(systemName: icon).frame(width: 24).foregroundStyle(.orange)
            Text(text).fixedSize(horizontal: false, vertical: true)
        }
    }
}

// MARK: - Pairing

struct PairView: View {
    @ObservedObject var link: MacLink
    var onDemo: () -> Void
    @StateObject private var finder = MacFinder()
    @StateObject private var nearby = BluetoothFinder()
    @State private var picked: FoundMac?
    @State private var manual = false
    @State private var code = ""
    @State private var address = ""

    var body: some View {
        NavigationStack {
            List {
                Section {
                    if finder.macs.isEmpty {
                        HStack(spacing: 12) {
                            ProgressView()
                            Text("Looking for your Mac…").foregroundStyle(.secondary)
                        }
                    }
                    ForEach(finder.macs) { mac in
                        Button {
                            picked = mac
                            code = ""
                        } label: {
                            Label(mac.name, systemImage: "laptopcomputer")
                        }
                    }
                } header: {
                    Text("Macs on this Wi-Fi")
                } footer: {
                    Text(finder.problem ?? "On your Mac, open Updraft Settings → Phone and click Pair a phone.")
                }
                Section {
                    if nearby.macs.isEmpty {
                        Text(nearby.problem ?? "None nearby yet.").foregroundStyle(.secondary)
                    }
                    ForEach(nearby.macs) { mac in
                        Button {
                            picked = FoundMac(id: mac.id.uuidString, name: mac.name, kind: .bluetooth, bleId: mac.id)
                            code = ""
                        } label: {
                            Label(mac.name, systemImage: "dot.radiowaves.left.and.right")
                        }
                    }
                } header: {
                    Text("Nearby over Bluetooth")
                } footer: {
                    Text("For when your iPhone and Mac aren't on the same Wi-Fi. Video is smaller and slower over Bluetooth.")
                }
                if let error = link.pairError {
                    Section { Text(error).foregroundStyle(.red) }
                }
                Section {
                    Button("Enter the Mac's address") { manual = true; code = "" }
                    Button("Try the demo", action: onDemo)
                }
            }
            .navigationTitle("Pair with your Mac")
            .overlay {
                if link.state == .connecting {
                    ProgressView("Pairing…").padding(24).background(.thinMaterial, in: RoundedRectangle(cornerRadius: 16))
                }
            }
        }
        .onAppear { finder.start(); nearby.start() }
        .onDisappear { finder.stop(); nearby.stop() }
        .sheet(item: $picked) { mac in
            CodeSheet(title: mac.name, code: $code) {
                link.pair(with: mac, code: code)
                picked = nil
            }
        }
        .sheet(isPresented: $manual) {
            CodeSheet(title: "Your Mac", code: $code, address: $address) {
                let parts = address.split(separator: ":")
                let host = String(parts.first ?? "")
                let port = parts.count > 1 ? UInt16(parts[1]) ?? 47470 : 47470
                link.pair(host: host, port: port, code: code)
                manual = false
            }
        }
    }
}

struct CodeSheet: View {
    let title: String
    @Binding var code: String
    var address: Binding<String>? = nil
    var onPair: () -> Void
    @FocusState private var focused: Bool

    var body: some View {
        NavigationStack {
            Form {
                if let address {
                    Section("Address") {
                        TextField("192.168.1.20:47470", text: address)
                            .keyboardType(.numbersAndPunctuation)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    }
                }
                Section {
                    TextField("6-digit code", text: $code)
                        .keyboardType(.numberPad)
                        .font(.system(size: 32, weight: .semibold, design: .monospaced))
                        .focused($focused)
                        .onChange(of: code) { _, new in code = String(new.filter(\.isNumber).prefix(6)) }
                } header: {
                    Text("Code shown on your Mac")
                } footer: {
                    Text("Updraft Settings → Phone → Pair a phone.")
                }
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button("Pair", action: onPair)
                        .disabled(code.count != 6 || (address?.wrappedValue.isEmpty ?? false))
                }
            }
            .onAppear { focused = address == nil }
        }
        .presentationDetents([.medium])
    }
}

// MARK: - Session

struct SessionView: View {
    @ObservedObject var link: MacLink
    var onLeave: (() -> Void)?
    @StateObject private var dictation = Dictation()
    @State private var text = ""
    @State private var confirmForget = false
    @State private var pickingModel = false
    @Environment(\.scenePhase) private var phase

    var body: some View {
        VStack(spacing: 0) {
            header
            screen
            transcript
            composer
        }
        .background(Color.black)
        .onAppear { link.connect(); link.setVideo(true) }
        .onDisappear { link.setVideo(false); link.disconnect() }
        .onChange(of: phase) { _, p in
            if p == .active { link.connect(); link.setVideo(true) }
            else if p == .background { link.disconnect() }
        }
        .onChange(of: dictation.text) { _, heard in if dictation.listening { text = heard } }
        .alert("\(link.assistantName) wants to", isPresented: Binding(get: { link.approval != nil }, set: { if !$0 { link.answer(false) } }), presenting: link.approval) { a in
            Button("Allow") { link.answer(true) }
            if a.allowAll { Button("Allow for this task") { link.answer(true, allTask: true) } }
            Button("Don't allow", role: .cancel) { link.answer(false) }
        } message: { a in
            Text(a.action)
        }
        .sheet(isPresented: $pickingModel) { ModelPicker(link: link) }
        .confirmationDialog("Forget this Mac?", isPresented: $confirmForget) {
            Button("Forget", role: .destructive) { link.forgetMac() }
        } message: {
            Text("You'll need a new code from your Mac to pair again.")
        }
    }

    private var header: some View {
        HStack(spacing: 8) {
            Circle().fill(dotColor).frame(width: 8, height: 8)
            VStack(alignment: .leading, spacing: 0) {
                Text(link.saved?.name ?? "Mac").font(.headline).lineLimit(1)
                Button {
                    link.refreshModels()
                    pickingModel = true
                } label: {
                    HStack(spacing: 3) {
                        Text(link.assistantModel.isEmpty ? link.assistantName : link.assistantModel).lineLimit(1)
                        Image(systemName: "chevron.down").font(.caption2.weight(.bold)).foregroundStyle(.orange)
                    }
                    .font(.caption).foregroundStyle(.secondary)
                }
                .accessibilityLabel("Choose the AI")
            }
            if let via = link.via, !link.isDemo {
                Label(via == .bluetooth ? "Bluetooth" : "Wi-Fi", systemImage: via == .bluetooth ? "dot.radiowaves.left.and.right" : "wifi")
                    .font(.caption).foregroundStyle(.secondary).labelStyle(.titleAndIcon)
            }
            Spacer()
            Menu {
                Button("New session", systemImage: "square.and.pencil") { link.newSession() }
                if let onLeave {
                    Button("Leave the demo", systemImage: "xmark", action: onLeave)
                } else {
                    Button("Forget this Mac", systemImage: "trash", role: .destructive) { confirmForget = true }
                }
            } label: {
                Image(systemName: "ellipsis.circle").font(.title3)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }

    private var dotColor: Color {
        switch link.state {
        case .connected: return .green
        case .connecting: return .yellow
        default: return .red
        }
    }

    private var screen: some View {
        ZStack {
            Color(white: 0.08)
            if let frame = link.frame {
                Image(uiImage: frame).resizable().interpolation(.medium).aspectRatio(contentMode: .fit)
            } else {
                VStack(spacing: 10) {
                    Image(systemName: "display").font(.largeTitle).foregroundStyle(.secondary)
                    Text(placeholder).font(.footnote).foregroundStyle(.secondary).multilineTextAlignment(.center).padding(.horizontal, 30)
                }
            }
            if link.working, !link.status.isEmpty {
                VStack {
                    Spacer()
                    Text(link.status)
                        .font(.footnote.weight(.medium))
                        .lineLimit(1)
                        .padding(.horizontal, 12).padding(.vertical, 6)
                        .background(.ultraThinMaterial, in: Capsule())
                        .padding(10)
                }
            }
        }
        .aspectRatio(16 / 10, contentMode: .fit)
    }

    private var placeholder: String {
        switch link.state {
        case .offline(let why): return why
        case .connecting: return "Connecting to your Mac…"
        default: return link.noVideo ? "Your Mac isn't sharing its screen yet. Check Screen Recording for Updraft on your Mac." : "Waiting for video…"
        }
    }

    private var transcript: some View {
        ScrollViewReader { proxy in
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 10) {
                    ForEach(link.lines) { line in
                        Text(line.text)
                            .font(line.kind == .note ? .footnote : .body)
                            .foregroundStyle(color(for: line.kind))
                            .frame(maxWidth: .infinity, alignment: line.kind == .you ? .trailing : .leading)
                            .multilineTextAlignment(line.kind == .you ? .trailing : .leading)
                            .id(line.id)
                    }
                }
                .padding(16)
            }
            .onChange(of: link.lines) { _, lines in
                if let last = lines.last { withAnimation { proxy.scrollTo(last.id, anchor: .bottom) } }
            }
        }
    }

    private func color(for kind: TranscriptLine.Kind) -> Color {
        switch kind {
        case .you: return .secondary
        case .claude: return .primary
        case .note: return .secondary
        case .error: return .red
        }
    }

    private var composer: some View {
        VStack(spacing: 6) {
            if let problem = dictation.problem {
                Text(problem).font(.footnote).foregroundStyle(.red)
            }
            HStack(spacing: 10) {
                TextField(dictation.listening ? "Listening…" : link.working ? "Tell \(link.assistantName) something else…" : "Ask \(link.assistantName)…", text: $text, axis: .vertical)
                    .lineLimit(1...4)
                    .padding(.horizontal, 16).padding(.vertical, 10)
                    .background(Color(white: 0.14), in: RoundedRectangle(cornerRadius: 22))
                    .onSubmit(send)
                    .submitLabel(.send)
                Button {
                    if dictation.listening { text = dictation.stop(); send() } else { dictation.start() }
                } label: {
                    Image(systemName: dictation.listening ? "waveform" : "mic.fill")
                        .font(.title3)
                        .frame(width: 44, height: 44)
                        .background(dictation.listening ? Color.blue : Color(white: 0.18), in: Circle())
                        .foregroundStyle(.white)
                }
                .accessibilityLabel(dictation.listening ? "Stop listening and send" : "Talk")
                if link.working {
                    Button(action: link.stop) {
                        Image(systemName: "stop.fill")
                            .font(.title3)
                            .frame(width: 44, height: 44)
                            .background(Color.red, in: Circle())
                            .foregroundStyle(.white)
                    }
                    .accessibilityLabel("Stop \(link.assistantName)")
                } else if !text.isEmpty {
                    Button(action: send) {
                        Image(systemName: "arrow.up")
                            .font(.title3.weight(.semibold))
                            .frame(width: 44, height: 44)
                            .background(Color.orange, in: Circle())
                            .foregroundStyle(.black)
                    }
                    .accessibilityLabel("Send")
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
    }

    private func send() {
        let t = text
        text = ""
        link.submit(t)
    }
}

// MARK: - Choosing the AI

struct ModelPicker: View {
    @ObservedObject var link: MacLink
    @Environment(\.dismiss) private var dismiss
    @State private var search = ""

    private var groups: [(String, [ModelChoice])] {
        let q = search.lowercased()
        let list = link.modelChoices.filter { q.isEmpty || "\($0.label) \($0.group) \($0.model)".lowercased().contains(q) }
        var order: [String] = []
        var byGroup: [String: [ModelChoice]] = [:]
        for c in list {
            if byGroup[c.group] == nil { order.append(c.group) }
            byGroup[c.group, default: []].append(c)
        }
        return order.map { ($0, byGroup[$0] ?? []) }
    }

    var body: some View {
        NavigationStack {
            List {
                if link.modelChoices.isEmpty {
                    HStack(spacing: 12) { ProgressView(); Text("Loading the list from your Mac…").foregroundStyle(.secondary) }
                }
                ForEach(groups, id: \.0) { group, choices in
                    Section(group) {
                        ForEach(choices) { c in
                            Button {
                                link.choose(c)
                                dismiss()
                            } label: {
                                HStack {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(c.label).foregroundStyle(c.ready ? .primary : .secondary)
                                        if !c.ready { Text(c.fix).font(.caption).foregroundStyle(.secondary) }
                                        else if !c.note.isEmpty { Text(c.note).font(.caption).foregroundStyle(.secondary) }
                                    }
                                    Spacer()
                                    if c.free { Text("free").font(.caption2).foregroundStyle(.secondary) }
                                    if c.worked == true { Image(systemName: "checkmark.seal").foregroundStyle(.green) }
                                    if c.worked == false { Image(systemName: "exclamationmark.triangle").foregroundStyle(.red) }
                                    if c.id == link.currentChoice { Image(systemName: "checkmark").foregroundStyle(.orange).fontWeight(.bold) }
                                }
                            }
                        }
                    }
                }
            }
            .searchable(text: $search, prompt: "Search models")
            .navigationTitle("Choose the AI")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("Done") { dismiss() } } }
        }
    }
}
