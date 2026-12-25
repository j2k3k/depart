// Pre-compiled native macOS WKWebView RPC test driver (NDJSON over stdin/stdout).
// Compiled once to tests/.cache/wk-runner via `swiftc -O`; boots real Safari WebKit in ~180ms.
// Zero external dependencies, non-persistent data store, zero focus stealing.
import AppKit
import Foundation
import WebKit

let app = NSApplication.shared
app.setActivationPolicy(.prohibited)

let BOOTSTRAP_JS = """
(() => {
    const post = (payload) => {
        try { window.webkit?.messageHandlers?.wkBridge?.postMessage(payload); } catch {}
    };
    const origErr = console.error.bind(console);
    console.error = (...args) => {
        post({ type: 'console.error', message: args.map(a => {
            if (a instanceof Error) return a.stack || a.message;
            if (typeof a === 'object') { try { return JSON.stringify(a); } catch { return String(a); } }
            return String(a);
        }).join(' ') });
        return origErr(...args);
    };
    window.addEventListener('error', (e) => {
        post({ type: 'window.error', message: String(e.message || e.error || 'Script error'), file: String(e.filename || ''), line: Number(e.lineno || 0) });
    });
    window.addEventListener('unhandledrejection', (e) => {
        const r = e.reason;
        post({ type: 'unhandledrejection', message: r instanceof Error ? (r.stack || r.message) : String(r) });
    });
    window.__wkDialogs = [];
    window.__wkConfirmQueue = [];
    window.__wkPromptQueue = [];
    window.confirm = (msg) => {
        window.__wkDialogs.push({ kind: 'confirm', message: String(msg || '') });
        return window.__wkConfirmQueue.length ? !!window.__wkConfirmQueue.shift() : true;
    };
    window.prompt = (msg, defVal) => {
        window.__wkDialogs.push({ kind: 'prompt', message: String(msg || '') });
        return window.__wkPromptQueue.length ? window.__wkPromptQueue.shift() : (defVal ?? null);
    };
})();
"""

func emit(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
          let line = String(data: data, encoding: .utf8) else { return }
    FileHandle.standardOutput.write(Data((line + "\n").utf8))
}

class Driver: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
    let window: NSWindow
    let webView: WKWebView
    var errors: [[String: Any]] = []
    var navDone: ((Error?) -> Void)?
    var navTimeout: DispatchWorkItem?

    init(width: CGFloat, height: CGFloat) {
        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = WKWebsiteDataStore.nonPersistent()
        cfg.preferences.setValue(true, forKey: "developerExtrasEnabled")
        let ucc = WKUserContentController()
        ucc.addUserScript(WKUserScript(source: BOOTSTRAP_JS, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        cfg.userContentController = ucc

        self.window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: width, height: height),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        self.webView = WKWebView(frame: NSRect(x: 0, y: 0, width: width, height: height), configuration: cfg)
        super.init()
        ucc.add(self, name: "wkBridge")
        self.webView.navigationDelegate = self
        self.window.contentView = self.webView
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        if let dict = message.body as? [String: Any] {
            errors.append(dict)
        }
    }

    func finishNav(_ err: Error?) {
        navTimeout?.cancel()
        navTimeout = nil
        if let cb = navDone {
            navDone = nil
            cb(err)
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        finishNav(nil)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        finishNav(error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        finishNav(error)
    }

    func startNavTimeout(_ seconds: Double = 10.0) {
        navTimeout?.cancel()
        let item = DispatchWorkItem { [weak self] in
            self?.finishNav(NSError(domain: "wk-runner", code: 408, userInfo: [NSLocalizedDescriptionKey: "Navigation timed out"]))
        }
        navTimeout = item
        DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: item)
    }

    func handle(_ req: [String: Any], done: @escaping () -> Void) {
        let id = req["id"] ?? 0
        let cmd = (req["cmd"] as? String) ?? ""

        switch cmd {
        case "goto":
            guard let urlStr = req["url"] as? String, let url = URL(string: urlStr) else {
                emit(["id": id, "ok": false, "error": "Invalid URL"])
                done()
                return
            }
            navDone = { err in
                if let e = err {
                    emit(["id": id, "ok": false, "error": e.localizedDescription])
                } else {
                    emit(["id": id, "ok": true])
                }
                done()
            }
            startNavTimeout()
            webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalAndRemoteCacheData, timeoutInterval: 10))

        case "reload":
            navDone = { err in
                if let e = err {
                    emit(["id": id, "ok": false, "error": e.localizedDescription])
                } else {
                    emit(["id": id, "ok": true])
                }
                done()
            }
            startNavTimeout()
            webView.reload()

        case "resize":
            let w = CGFloat((req["width"] as? NSNumber)?.doubleValue ?? 402)
            let h = CGFloat((req["height"] as? NSNumber)?.doubleValue ?? 812)
            window.setContentSize(NSSize(width: w, height: h))
            webView.frame = NSRect(x: 0, y: 0, width: w, height: h)
            webView.evaluateJavaScript("window.__departTest?.viewport?.sync?.(); true") { _, _ in
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.016) {
                    emit(["id": id, "ok": true, "width": Double(w), "height": Double(h)])
                    done()
                }
            }

        case "eval":
            let js = (req["js"] as? String) ?? "return null;"
            webView.callAsyncJavaScript(js, arguments: [:], in: nil, in: .page) { result in
                switch result {
                case .success(let val):
                    if let s = val as? String {
                        emit(["id": id, "ok": true, "json": s])
                    } else if val is NSNull {
                        emit(["id": id, "ok": true, "json": "null"])
                    } else {
                        emit(["id": id, "ok": true, "json": String(describing: val)])
                    }
                case .failure(let err):
                    emit(["id": id, "ok": false, "error": err.localizedDescription])
                }
                done()
            }

        case "errors":
            emit(["id": id, "ok": true, "errors": errors])
            done()

        case "clearErrors":
            errors.removeAll()
            emit(["id": id, "ok": true])
            done()

        case "screenshot":
            guard let path = req["path"] as? String else {
                emit(["id": id, "ok": false, "error": "Missing path"])
                done()
                return
            }
            let cfg = WKSnapshotConfiguration()
            webView.takeSnapshot(with: cfg) { image, err in
                if let e = err {
                    emit(["id": id, "ok": false, "error": e.localizedDescription])
                    done()
                    return
                }
                guard let img = image,
                      let tiff = img.tiffRepresentation,
                      let rep = NSBitmapImageRep(data: tiff),
                      let png = rep.representation(using: .png, properties: [:]) else {
                    emit(["id": id, "ok": false, "error": "Failed to encode PNG"])
                    done()
                    return
                }
                do {
                    let fileURL = URL(fileURLWithPath: path)
                    try FileManager.default.createDirectory(at: fileURL.deletingLastPathComponent(), withIntermediateDirectories: true)
                    try png.write(to: fileURL)
                    emit(["id": id, "ok": true, "path": path, "bytes": png.count])
                } catch {
                    emit(["id": id, "ok": false, "error": error.localizedDescription])
                }
                done()
            }

        case "quit":
            emit(["id": id, "ok": true])
            done()
            DispatchQueue.main.async { NSApp.terminate(nil) }

        default:
            emit(["id": id, "ok": false, "error": "Unknown cmd: \(cmd)"])
            done()
        }
    }
}

var initW: CGFloat = 402
var initH: CGFloat = 812
let argv = CommandLine.arguments
var idx = 1
while idx < argv.count {
    if argv[idx] == "--width", idx + 1 < argv.count, let v = Double(argv[idx + 1]) { initW = CGFloat(v); idx += 2 }
    else if argv[idx] == "--height", idx + 1 < argv.count, let v = Double(argv[idx + 1]) { initH = CGFloat(v); idx += 2 }
    else { idx += 1 }
}

let driver = Driver(width: initW, height: initH)
emit(["ready": true, "width": Double(initW), "height": Double(initH)])

DispatchQueue.global(qos: .userInitiated).async {
    let sem = DispatchSemaphore(value: 0)
    while let line = readLine(strippingNewline: true) {
        if line.isEmpty { continue }
        guard let data = line.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            emit(["id": 0, "ok": false, "error": "Malformed JSON"])
            continue
        }
        DispatchQueue.main.async {
            driver.handle(obj) { sem.signal() }
        }
        sem.wait()
    }
    DispatchQueue.main.async { NSApp.terminate(nil) }
}

app.run()
