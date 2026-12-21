// Keychain storage for the pairing token, voice input, and the demo.
import AVFoundation
import Foundation
import Security
import Speech
import UIKit

enum Keychain {
    private static let service = "app.updraft.remote"

    static func save(_ key: String, _ value: String) {
        delete(key)
        let q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
            kSecValueData as String: Data(value.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        SecItemAdd(q as CFDictionary, nil)
    }

    static func read(_ key: String) -> String? {
        let q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var out: AnyObject?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    static func delete(_ key: String) {
        let q: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: key,
        ]
        SecItemDelete(q as CFDictionary)
    }
}

/// Speech to text with Apple's speech recognizer, on the iPhone when it can.
final class Dictation: ObservableObject {
    @Published var text = ""
    @Published var listening = false
    @Published var problem: String?

    private let recognizer = SFSpeechRecognizer()
    private let engine = AVAudioEngine()
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?

    func start() {
        problem = nil
        SFSpeechRecognizer.requestAuthorization { auth in
            DispatchQueue.main.async {
                guard auth == .authorized else {
                    self.problem = "Allow Speech Recognition for Updraft in Settings to talk to Claude."
                    return
                }
                AVAudioApplication.requestRecordPermission { granted in
                    DispatchQueue.main.async {
                        if granted { self.begin() }
                        else { self.problem = "Allow the microphone for Updraft in Settings to talk to Claude." }
                    }
                }
            }
        }
    }

    private func begin() {
        guard let recognizer, recognizer.isAvailable else {
            problem = "Speech recognition isn't available right now."
            return
        }
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.record, mode: .measurement, options: .duckOthers)
            try session.setActive(true, options: .notifyOthersOnDeactivation)
            let req = SFSpeechAudioBufferRecognitionRequest()
            req.shouldReportPartialResults = true
            if recognizer.supportsOnDeviceRecognition { req.requiresOnDeviceRecognition = true }
            request = req
            let input = engine.inputNode
            let format = input.outputFormat(forBus: 0)
            input.removeTap(onBus: 0)
            input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in req.append(buffer) }
            engine.prepare()
            try engine.start()
            text = ""
            listening = true
            task = recognizer.recognitionTask(with: req) { [weak self] result, error in
                DispatchQueue.main.async {
                    guard let self else { return }
                    if let result { self.text = result.bestTranscription.formattedString }
                    if error != nil || result?.isFinal == true { self.finish() }
                }
            }
        } catch {
            problem = "Couldn't start the microphone (\(error.localizedDescription))."
            finish()
        }
    }

    /// Stops listening and returns what was heard.
    @discardableResult
    func stop() -> String {
        let heard = text
        request?.endAudio()
        finish()
        return heard
    }

    private func finish() {
        if engine.isRunning { engine.stop() }
        engine.inputNode.removeTap(onBus: 0)
        task?.cancel()
        task = nil
        request = nil
        listening = false
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
}

/// A pretend Mac for trying the app (and for App Review) without Updraft running.
final class DemoScript {
    private weak var link: MacLink?
    private var steps: [DispatchWorkItem] = []
    private var phase = 0

    init(link: MacLink) { self.link = link }

    func start() {
        guard let link else { return }
        link.frame = DemoScript.render(phase: 0, typed: "")
        if link.lines.isEmpty {
            link.add(.note, "This is a demo. Nothing here controls a real Mac. Try “check the weather in Lisbon”.")
        }
    }

    func run(_ task: String) {
        stop()
        guard let link else { return }
        link.working = true
        let query = task.count > 34 ? String(task.prefix(34)) + "…" : task
        let script: [(Double, String, Int, String)] = [
            (0.4, "Opening the browser", 1, ""),
            (1.4, "Clicking the search box", 2, ""),
            (2.2, "Typing “\(query)”", 2, query),
            (3.4, "Pressing Return", 3, query),
            (4.6, "Reading the results", 3, query),
        ]
        for (delay, status, phase, typed) in script {
            schedule(delay) { link.status = status; link.frame = DemoScript.render(phase: phase, typed: typed) }
        }
        schedule(5.8) {
            link.approval = Approval(id: 1, action: "Share these results with Dana by email", allowAll: false)
            link.status = "Waiting for you to approve"
        }
    }

    func answered(_ ok: Bool) {
        guard let link else { return }
        schedule(0.6) {
            link.working = false
            link.status = ""
            link.add(.claude, ok ? "Done. In this demo nothing was really sent." : "OK, I didn't send it.")
        }
    }

    func stop() {
        steps.forEach { $0.cancel() }
        steps = []
        if let link, link.working {
            link.working = false
            link.status = ""
            link.add(.note, "Stopped.")
        }
    }

    private func schedule(_ after: Double, _ fn: @escaping () -> Void) {
        let w = DispatchWorkItem(block: fn)
        steps.append(w)
        DispatchQueue.main.asyncAfter(deadline: .now() + after, execute: w)
    }

    /// Draws a simple pretend desktop with a browser window.
    static func render(phase: Int, typed: String) -> UIImage {
        let size = CGSize(width: 1280, height: 800)
        return UIGraphicsImageRenderer(size: size).image { ctx in
            let c = ctx.cgContext
            let colors = [UIColor(red: 0.16, green: 0.14, blue: 0.24, alpha: 1).cgColor, UIColor(red: 0.36, green: 0.22, blue: 0.30, alpha: 1).cgColor]
            if let g = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors as CFArray, locations: [0, 1]) {
                c.drawLinearGradient(g, start: .zero, end: CGPoint(x: size.width, y: size.height), options: [])
            }
            UIColor(white: 0, alpha: 0.35).setFill()
            c.fill(CGRect(x: 0, y: 0, width: size.width, height: 28))
            let menu: [NSAttributedString.Key: Any] = [.font: UIFont.systemFont(ofSize: 15, weight: .semibold), .foregroundColor: UIColor.white]
            ("  Demo Mac" as NSString).draw(at: CGPoint(x: 12, y: 5), withAttributes: menu)
            guard phase > 0 else {
                let big: [NSAttributedString.Key: Any] = [.font: UIFont.systemFont(ofSize: 40, weight: .bold), .foregroundColor: UIColor(white: 1, alpha: 0.85)]
                ("Ask Claude to do something" as NSString).draw(at: CGPoint(x: 390, y: 370), withAttributes: big)
                return
            }
            let win = CGRect(x: 140, y: 80, width: 1000, height: 640)
            UIColor.white.setFill()
            UIBezierPath(roundedRect: win, cornerRadius: 14).fill()
            UIColor(white: 0.93, alpha: 1).setFill()
            UIBezierPath(roundedRect: CGRect(x: win.minX, y: win.minY, width: win.width, height: 56), byRoundingCorners: [.topLeft, .topRight], cornerRadii: CGSize(width: 14, height: 14)).fill()
            let field = CGRect(x: win.minX + 150, y: win.minY + 120, width: 700, height: 54)
            UIColor(white: phase >= 2 ? 0.98 : 0.95, alpha: 1).setFill()
            UIBezierPath(roundedRect: field, cornerRadius: 27).fill()
            UIColor(red: 0.24, green: 0.49, blue: 1, alpha: phase == 2 ? 1 : 0.25).setStroke()
            let ring = UIBezierPath(roundedRect: field, cornerRadius: 27)
            ring.lineWidth = 2
            ring.stroke()
            let body: [NSAttributedString.Key: Any] = [.font: UIFont.systemFont(ofSize: 22), .foregroundColor: UIColor.darkGray]
            ((typed.isEmpty ? "Search the web" : typed) as NSString).draw(at: CGPoint(x: field.minX + 26, y: field.minY + 14), withAttributes: body)
            if phase >= 3 {
                let title: [NSAttributedString.Key: Any] = [.font: UIFont.systemFont(ofSize: 26, weight: .semibold), .foregroundColor: UIColor.black]
                ("Lisbon · 19°C, sunny" as NSString).draw(at: CGPoint(x: win.minX + 150, y: win.minY + 220), withAttributes: title)
                for i in 0..<4 {
                    UIColor(white: 0.9, alpha: 1).setFill()
                    c.fill(CGRect(x: win.minX + 150, y: win.minY + 290 + CGFloat(i) * 60, width: CGFloat(640 - i * 70), height: 18))
                }
            }
        }
    }
}
