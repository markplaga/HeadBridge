// HeadBridge — streams AirPods head motion to web pages on this Mac.
//
// Reads CMHeadphoneMotionManager (macOS 14+) and broadcasts each sample as JSON
// over a WebSocket at ws://localhost:8765. Lives in the menu bar.

import AppKit
import CoreMotion
import Network

let kPort: UInt16 = 8765
let kVersion = "0.1.0"
let kDemoURL = "https://markplaga.github.io/HeadBridge/"

// MARK: - WebSocket server (localhost only)

final class PoseServer {
    private let port: NWEndpoint.Port
    private var listener: NWListener?
    private var clients: [ObjectIdentifier: NWConnection] = [:]
    private let queue = DispatchQueue(label: "headbridge.server")

    /// Called on the main queue.
    var onClientCountChange: ((Int) -> Void)?
    /// Called on the server queue when a page connects, so it can be sent the current status.
    var onClientJoined: ((NWConnection) -> Void)?
    /// Called on the main queue for any text a page sends.
    var onMessage: ((String) -> Void)?
    /// Called on the main queue if the listener fails (e.g. port already in use).
    var onError: ((String) -> Void)?

    init(port: UInt16) {
        self.port = NWEndpoint.Port(rawValue: port)!
    }

    func start() throws {
        let params = NWParameters.tcp
        let wsOptions = NWProtocolWebSocket.Options()
        wsOptions.autoReplyPing = true
        params.defaultProtocolStack.applicationProtocols.insert(wsOptions, at: 0)
        params.requiredInterfaceType = .loopback   // never reachable from the network
        params.allowLocalEndpointReuse = true

        let listener = try NWListener(using: params, on: port)
        listener.newConnectionHandler = { [weak self] conn in self?.accept(conn) }
        listener.stateUpdateHandler = { [weak self] state in
            if case .failed(let error) = state {
                let text = "\(error)"
                DispatchQueue.main.async { self?.onError?(text) }
            }
        }
        listener.start(queue: queue)
        self.listener = listener
    }

    private func accept(_ conn: NWConnection) {
        let id = ObjectIdentifier(conn)
        conn.stateUpdateHandler = { [weak self, weak conn] state in
            guard let self, let conn else { return }
            switch state {
            case .ready:
                self.clients[id] = conn
                self.notifyCount()
                self.onClientJoined?(conn)
                self.receive(on: conn)
            case .failed(_):
                conn.cancel()
                self.clients.removeValue(forKey: id)
                self.notifyCount()
            case .cancelled:
                self.clients.removeValue(forKey: id)
                self.notifyCount()
            default:
                break
            }
        }
        conn.start(queue: queue)
    }

    private func receive(on conn: NWConnection) {
        conn.receiveMessage { [weak self] data, _, _, error in
            if let data, let text = String(data: data, encoding: .utf8) {
                DispatchQueue.main.async { self?.onMessage?(text) }
            }
            if error == nil, case .ready = conn.state {
                self?.receive(on: conn)
            } else {
                conn.cancel()
            }
        }
    }

    private func notifyCount() {
        let n = clients.count
        DispatchQueue.main.async { self.onClientCountChange?(n) }
    }

    func send(_ text: String, to conn: NWConnection) {
        let meta = NWProtocolWebSocket.Metadata(opcode: .text)
        let context = NWConnection.ContentContext(identifier: "headbridge", metadata: [meta])
        conn.send(content: Data(text.utf8), contentContext: context, isComplete: true, completion: .idempotent)
    }

    func broadcast(_ text: String) {
        queue.async {
            for conn in self.clients.values { self.send(text, to: conn) }
        }
    }
}

// MARK: - Head motion

final class HeadMotion: NSObject, CMHeadphoneMotionManagerDelegate {
    private let manager = CMHeadphoneMotionManager()

    /// All callbacks arrive on the main queue.
    var onMotion: ((CMDeviceMotion) -> Void)?
    var onChange: (() -> Void)?

    private(set) var headphonesConnected = false
    private(set) var lastError: String?

    var available: Bool { manager.isDeviceMotionAvailable }

    var authorization: String {
        switch CMHeadphoneMotionManager.authorizationStatus() {
        case .authorized: return "authorized"
        case .denied: return "denied"
        case .restricted: return "restricted"
        case .notDetermined: return "notDetermined"
        @unknown default: return "unknown"
        }
    }

    func start() {
        manager.delegate = self
        guard manager.isDeviceMotionAvailable else {
            lastError = "Headphone motion isn't available on this Mac."
            onChange?()
            return
        }
        manager.startDeviceMotionUpdates(to: .main) { [weak self] motion, error in
            guard let self else { return }
            if let error {
                self.lastError = error.localizedDescription
                self.onChange?()
                return
            }
            if let motion {
                if !self.headphonesConnected {
                    // Some systems deliver data before the connect callback.
                    self.headphonesConnected = true
                    self.onChange?()
                }
                self.onMotion?(motion)
            }
        }
    }

    func headphoneMotionManagerDidConnect(_ manager: CMHeadphoneMotionManager) {
        DispatchQueue.main.async {
            self.headphonesConnected = true
            self.lastError = nil
            self.onChange?()
        }
    }

    func headphoneMotionManagerDidDisconnect(_ manager: CMHeadphoneMotionManager) {
        DispatchQueue.main.async {
            self.headphonesConnected = false
            self.onChange?()
        }
    }
}

// MARK: - JSON helpers

func jsonString(_ object: [String: Any]) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: object),
          let text = String(data: data, encoding: .utf8) else { return "{}" }
    return text
}

func deg(_ radians: Double) -> Double { (radians * 180 / .pi * 100).rounded() / 100 }
func r4(_ v: Double) -> Double { (v * 10000).rounded() / 10000 }

func poseMessage(_ m: CMDeviceMotion) -> String {
    let q = m.attitude.quaternion
    return jsonString([
        "type": "pose",
        "t": r4(m.timestamp),
        "q": [r4(q.x), r4(q.y), r4(q.z), r4(q.w)],
        "yaw": deg(m.attitude.yaw),
        "pitch": deg(m.attitude.pitch),
        "roll": deg(m.attitude.roll),
        "rate": [r4(m.rotationRate.x), r4(m.rotationRate.y), r4(m.rotationRate.z)],
        "accel": [r4(m.userAcceleration.x), r4(m.userAcceleration.y), r4(m.userAcceleration.z)],
        "gravity": [r4(m.gravity.x), r4(m.gravity.y), r4(m.gravity.z)],
    ])
}

// MARK: - Menu bar app

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    let server = PoseServer(port: kPort)
    let motion = HeadMotion()

    var statusItem: NSStatusItem!
    let headphonesItem = NSMenuItem(title: "AirPods: waiting…", action: nil, keyEquivalent: "")
    let pagesItem = NSMenuItem(title: "Web pages connected: 0", action: nil, keyEquivalent: "")
    let errorItem = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    var clientCount = 0
    var serverError: String?

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMenu()

        server.onClientCountChange = { [weak self] n in
            self?.clientCount = n
            self?.refresh()
        }
        server.onClientJoined = { [weak self] conn in
            // Runs on the server queue; read the status on main, then send.
            DispatchQueue.main.async {
                guard let self else { return }
                self.server.send(self.statusMessage(), to: conn)
            }
        }
        server.onMessage = { [weak self] text in
            guard let self else { return }
            if text.contains("\"hello\"") || text.contains("\"status\"") {
                self.server.broadcast(self.statusMessage())
            }
        }
        server.onError = { [weak self] text in
            self?.serverError = "Server error: \(text)"
            self?.refresh()
        }

        motion.onMotion = { [weak self] m in
            self?.server.broadcast(poseMessage(m))
        }
        motion.onChange = { [weak self] in
            guard let self else { return }
            self.server.broadcast(self.statusMessage())
            self.refresh()
        }

        do {
            try server.start()
        } catch {
            serverError = "Couldn't open port \(kPort): \(error.localizedDescription)"
        }
        motion.start()
        refresh()
    }

    func statusMessage() -> String {
        jsonString([
            "type": "status",
            "app": "HeadBridge",
            "version": kVersion,
            "available": motion.available,
            "headphones": motion.headphonesConnected,
            "auth": motion.authorization,
            "error": motion.lastError.map { $0 as Any } ?? NSNull(),
        ])
    }

    func buildMenu() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        let menu = NSMenu()
        menu.autoenablesItems = false
        headphonesItem.isEnabled = false
        pagesItem.isEnabled = false
        errorItem.isEnabled = false
        menu.addItem(headphonesItem)
        menu.addItem(pagesItem)
        menu.addItem(errorItem)
        let portItem = NSMenuItem(title: "Streaming on ws://localhost:\(kPort)", action: nil, keyEquivalent: "")
        portItem.isEnabled = false
        menu.addItem(portItem)
        menu.addItem(.separator())

        let demo = NSMenuItem(title: "Open Demo Page", action: #selector(openDemo), keyEquivalent: "d")
        demo.target = self
        menu.addItem(demo)

        let privacy = NSMenuItem(title: "Motion Permission Settings…", action: #selector(openPrivacy), keyEquivalent: "")
        privacy.target = self
        menu.addItem(privacy)

        menu.addItem(.separator())
        menu.addItem(NSMenuItem(title: "Quit HeadBridge", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
        statusItem.menu = menu
    }

    func refresh() {
        let live = motion.headphonesConnected
        if let button = statusItem.button {
            let symbol = live ? "airpods" : "airpods.gen3"
            if let image = NSImage(systemSymbolName: symbol, accessibilityDescription: "HeadBridge") {
                image.isTemplate = true
                button.image = image
                button.title = live ? "" : " ·"
            } else {
                button.title = live ? "● Head" : "○ Head"
            }
            button.alphaValue = live ? 1.0 : 0.55
        }

        if !motion.available {
            headphonesItem.title = "Headphone motion not available on this Mac"
        } else if motion.authorization == "denied" || motion.authorization == "restricted" {
            headphonesItem.title = "Motion permission is off — see settings below"
        } else {
            headphonesItem.title = live ? "AirPods: streaming head motion" : "AirPods: not connected (put them in)"
        }
        pagesItem.title = "Web pages connected: \(clientCount)"

        let err = serverError ?? motion.lastError
        errorItem.title = err ?? ""
        errorItem.isHidden = (err == nil)
    }

    @objc func openDemo() {
        if let url = URL(string: kDemoURL) { NSWorkspace.shared.open(url) }
    }

    @objc func openPrivacy() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Motion") {
            NSWorkspace.shared.open(url)
        }
    }
}

// MARK: - Entry point

// Top-level code isn't treated as main-actor code by newer compilers, so say so explicitly.
MainActor.assumeIsolated {
    let app = NSApplication.shared
    let delegate = AppDelegate()
    app.delegate = delegate
    app.setActivationPolicy(.accessory)
    app.run()
}
