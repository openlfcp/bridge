// The macOS notification when writing stops on an uncertified or withdrawn macOS (A§9.3a, U П4):
// at once, then once a week while it stays stopped; it ends once the OS is certified. The signal
// is `cert.state` (E-051; until then a fake source); the clock is injected.

import Foundation

/// Where the shell learns cert.state: "certified", "uncertified", "withdrawn", … (gate.ts).
public protocol CertStateSource: AnyObject {
  func certState() -> String?
}

public final class StopNotice {
  public static let interval: TimeInterval = 7 * 24 * 3600

  let source: CertStateSource
  /// A wall-clock scheduler in the app (a week spans sleep); a fake one in tests.
  let clock: Scheduler
  let osVersion: String
  let notify: (String) -> Void
  /// When the last notification went out; the app keeps it across launches.
  public private(set) var lastNotifiedAt: TimeInterval? { didSet { onChange?(lastNotifiedAt) } }
  /// Called whenever lastNotifiedAt changes, the weekly timer included: the app persists it.
  public var onChange: ((TimeInterval?) -> Void)?
  private var timer: Cancellable?

  public init(
    source: CertStateSource, clock: Scheduler, osVersion: String,
    lastNotifiedAt: TimeInterval? = nil, notify: @escaping (String) -> Void
  ) {
    self.source = source
    self.clock = clock
    self.osVersion = osVersion
    self.lastNotifiedAt = lastNotifiedAt
    self.notify = notify
  }

  public var message: String {
    "Syncing to Reminders is paused until we check macOS \(osVersion). Your reminders stay as they are."
  }

  /// Writing is stopped because of this macOS (not the artifact: that is Check's).
  public var stopped: Bool { ["uncertified", "withdrawn"].contains(source.certState() ?? "") }

  /// Call when cert.state may have changed (and at launch, and on wake); idempotent.
  public func evaluate() {
    timer?.cancel()
    timer = nil
    // Unknown (no gate result yet): neither notify nor forget the last notice.
    guard source.certState() != nil else { return }
    guard stopped else {
      lastNotifiedAt = nil
      return
    }
    let now = clock.now()
    var next = Self.interval
    if let last = lastNotifiedAt, now - last < Self.interval {
      next = Self.interval - (now - last)
    } else {
      lastNotifiedAt = now
      notify(message)
    }
    timer = clock.after(next) { [weak self] in self?.evaluate() }
  }
}
