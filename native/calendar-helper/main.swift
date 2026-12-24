import AppKit
import EventKit
import Foundation

struct HelperCalendarMeta: Encodable {
  let name: String
  let type: String
  let allowsModifications: Bool
  let color: String?
  let isDefault: Bool
}

struct HelperEvent: Encodable {
  let eventId: String
  let baseEventId: String
  let title: String
  let calendarName: String
  let calendarType: String
  let calendarColor: String?
  let startAt: Int64
  let endAt: Int64
  let allDay: Bool
  let notes: String
  let isRecurring: Bool
  let occurrenceAt: Int64?
  let isReadOnly: Bool
}

struct HelperSuccessOutput: Encodable {
  let status: String
  let calendarMeta: [HelperCalendarMeta]
  let defaultCalendarName: String
  let events: [HelperEvent]
  let event: HelperEvent?
}

struct HelperErrorOutput: Encodable {
  let status: String
  let code: String
}

struct CreatePayload: Decodable {
  let title: String
  let startAt: Int64
  let endAt: Int64
  let allDay: Bool?
  let notes: String?
  let calendarName: String?
}

struct UpdatePayload: Decodable {
  let eventId: String
  let baseEventId: String?
  let occurrenceAt: Int64?
  let span: String?
  let title: String
  let startAt: Int64
  let endAt: Int64
  let allDay: Bool?
  let notes: String?
  let calendarName: String?
}

struct DeletePayload: Decodable {
  let eventId: String
  let baseEventId: String?
  let occurrenceAt: Int64?
  let span: String?
}

final class AccessRequestBox: @unchecked Sendable {
  var granted = false
}

func writeJSON<T: Encodable>(_ value: T) {
  let encoder = JSONEncoder()
  if let data = try? encoder.encode(value),
     let text = String(data: data, encoding: .utf8) {
    print(text)
  } else {
    print("{\"status\":\"error\",\"code\":\"ENCODING_FAILED\"}")
  }
}

func failWithError(_ code: String) -> Never {
  let denied = code == "PERMISSION_DENIED"
  writeJSON(HelperErrorOutput(status: denied ? "denied" : "error", code: code))
  exit(denied ? 2 : 1)
}

func parseISO8601(_ value: String) -> Date? {
  let withFractional = ISO8601DateFormatter()
  withFractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  if let date = withFractional.date(from: value) {
    return date
  }

  let standard = ISO8601DateFormatter()
  standard.formatOptions = [.withInternetDateTime]
  return standard.date(from: value)
}

func calendarTypeString(_ type: EKCalendarType) -> String {
  switch type {
  case .local:
    return "local"
  case .calDAV:
    return "calDAV"
  case .exchange:
    return "exchange"
  case .subscription:
    return "subscription"
  case .birthday:
    return "birthday"
  @unknown default:
    return "unknown"
  }
}

func cgColorToHex(_ cgColor: CGColor?) -> String? {
  guard let cgColor,
        let nsColor = NSColor(cgColor: cgColor)?.usingColorSpace(.sRGB) else {
    return nil
  }
  let r = Int((nsColor.redComponent * 255.0).rounded())
  let g = Int((nsColor.greenComponent * 255.0).rounded())
  let b = Int((nsColor.blueComponent * 255.0).rounded())
  return String(format: "#%02X%02X%02X", max(0, min(255, r)), max(0, min(255, g)), max(0, min(255, b)))
}

func toEpochMillis(_ date: Date) -> Int64 {
  Int64((date.timeIntervalSince1970 * 1000.0).rounded())
}

func fromEpochMillis(_ ms: Int64) -> Date {
  Date(timeIntervalSince1970: Double(ms) / 1000.0)
}

func mapEKEvent(_ event: EKEvent) -> HelperEvent? {
  guard let start = event.startDate, let end = event.endDate else {
    return nil
  }
  let baseId = event.eventIdentifier ?? UUID().uuidString
  let isRecurring = event.hasRecurrenceRules
  let occurrenceMs: Int64?
  let eventId: String
  if isRecurring {
    let occurrence = event.occurrenceDate ?? start
    let occMs = toEpochMillis(occurrence)
    occurrenceMs = occMs
    eventId = "\(baseId)::\(occMs)"
  } else {
    occurrenceMs = nil
    eventId = baseId
  }

  return HelperEvent(
    eventId: eventId,
    baseEventId: baseId,
    title: event.title ?? "",
    calendarName: event.calendar?.title ?? "",
    calendarType: event.calendar.map { calendarTypeString($0.type) } ?? "unknown",
    calendarColor: cgColorToHex(event.calendar?.cgColor),
    startAt: toEpochMillis(start),
    endAt: toEpochMillis(end),
    allDay: event.isAllDay,
    notes: event.notes ?? "",
    isRecurring: isRecurring,
    occurrenceAt: occurrenceMs,
    isReadOnly: !(event.calendar?.allowsContentModifications ?? false)
  )
}

enum CommandMode {
  case listCalendars
  case fetchEvents(start: Date, end: Date)
  case createEvent(CreatePayload)
  case updateEvent(UpdatePayload)
  case deleteEvent(DeletePayload)
}

// Decode before requesting calendar access. Event contents never appear in process arguments.
func readPayload<T: Decodable>() -> T {
  let data = FileHandle.standardInput.readDataToEndOfFile()
  guard let payload = try? JSONDecoder().decode(T.self, from: data) else {
    failWithError("INVALID_REQUEST")
  }
  return payload
}

func parseArguments(_ args: [String]) -> CommandMode {
  if args.count == 2 {
    switch args[1] {
    case "--list-calendars": return .listCalendars
    case "--create": return .createEvent(readPayload())
    case "--update": return .updateEvent(readPayload())
    case "--delete": return .deleteEvent(readPayload())
    default: break
    }
  }
  guard args.count == 5, args[1] == "--start", args[3] == "--end",
        let start = parseISO8601(args[2]), let end = parseISO8601(args[4]) else {
    failWithError("INVALID_REQUEST")
  }
  return .fetchEvents(start: start, end: end)
}

func ensureFullCalendarAccess(_ store: EKEventStore) {
  let status = EKEventStore.authorizationStatus(for: .event)
  switch status {
  case .fullAccess:
    return
  case .notDetermined:
    let semaphore = DispatchSemaphore(value: 0)
    let box = AccessRequestBox()
    store.requestFullAccessToEvents { granted, _ in
      box.granted = granted
      semaphore.signal()
    }
    semaphore.wait()
    if !box.granted { failWithError("PERMISSION_DENIED") }
  case .denied, .restricted, .writeOnly:
    failWithError("PERMISSION_DENIED")
  @unknown default:
    failWithError("PERMISSION_DENIED")
  }
}

func resolveTargetCalendar(_ store: EKEventStore, requestedName: String?) -> EKCalendar {
  if let name = requestedName, !name.isEmpty {
    // Calendar names are not unique across accounts. Never redirect an explicit write.
    let matches = store.calendars(for: .event).filter { $0.title == name }
    guard matches.count == 1, let calendar = matches.first else { failWithError("AMBIGUOUS_CALENDAR") }
    guard calendar.allowsContentModifications else { failWithError("READ_ONLY") }
    return calendar
  }
  guard let calendar = store.defaultCalendarForNewEvents, calendar.allowsContentModifications else {
    failWithError("NO_DEFAULT_CALENDAR")
  }
  return calendar
}

func findEvent(
  _ store: EKEventStore,
  eventId: String,
  baseEventId: String?,
  occurrenceAt: Int64?
) -> EKEvent? {
  let splitParts = eventId.components(separatedBy: "::")
  let resolvedBaseId = baseEventId ?? splitParts.first ?? eventId
  let resolvedOccMs: Int64? = occurrenceAt ?? (splitParts.count > 1 ? Int64(splitParts[1]) : nil)

  // For recurring events with an occurrence timestamp, query a tight window around that occurrence
  if let occMs = resolvedOccMs {
    let occDate = fromEpochMillis(occMs)
    let startWindow = occDate.addingTimeInterval(-3600 * 24)
    let endWindow = occDate.addingTimeInterval(3600 * 24)
    let predicate = store.predicateForEvents(withStart: startWindow, end: endWindow, calendars: nil)
    // The series identifier alone may resolve to a different occurrence.
    // Leave the draft pending if the selected instance disappeared or moved.
    return store.events(matching: predicate).first { candidate in
      guard candidate.eventIdentifier == resolvedBaseId,
            let date = candidate.occurrenceDate ?? candidate.startDate else { return false }
      return toEpochMillis(date) == occMs
    }
  }

  if let direct = store.event(withIdentifier: resolvedBaseId) {
    return direct
  }
  return store.event(withIdentifier: eventId)
}

func resolveSpan(_ raw: String?) -> EKSpan {
  if raw == "futureEvents" {
    return .futureEvents
  }
  return .thisEvent
}

let mode = parseArguments(CommandLine.arguments)
let eventStore = EKEventStore()
ensureFullCalendarAccess(eventStore)

let allCalendars = eventStore.calendars(for: .event)
let defaultCalId = eventStore.defaultCalendarForNewEvents?.calendarIdentifier
let defaultCalName = eventStore.defaultCalendarForNewEvents?.title ?? ""

// Keep every name so the UI can distinguish duplicate titles across accounts.
let calendarMetaList = allCalendars.map { calendar in
  HelperCalendarMeta(
    name: calendar.title,
    type: calendarTypeString(calendar.type),
    allowsModifications: calendar.allowsContentModifications,
    color: cgColorToHex(calendar.cgColor),
    isDefault: calendar.calendarIdentifier == defaultCalId
  )
}

switch mode {
case .listCalendars:
  writeJSON(
    HelperSuccessOutput(
      status: "ok",
      calendarMeta: calendarMetaList,
      defaultCalendarName: defaultCalName,
      events: [],
      event: nil
    )
  )

case let .fetchEvents(startDate, endDate):
  let predicate = eventStore.predicateForEvents(withStart: startDate, end: endDate, calendars: nil)
  let ekEvents = eventStore.events(matching: predicate)
  let mappedEvents = ekEvents.compactMap(mapEKEvent)

  writeJSON(
    HelperSuccessOutput(
      status: "ok",
      calendarMeta: calendarMetaList,
      defaultCalendarName: defaultCalName,
      events: mappedEvents,
      event: nil
    )
  )

case let .createEvent(payload):
  let event = EKEvent(eventStore: eventStore)
  event.calendar = resolveTargetCalendar(eventStore, requestedName: payload.calendarName)
  event.title = payload.title
  event.isAllDay = payload.allDay ?? false
  event.startDate = fromEpochMillis(payload.startAt)
  event.endDate = fromEpochMillis(max(payload.endAt, payload.startAt + 60_000))
  event.notes = payload.notes ?? ""
  do {
    try eventStore.save(event, span: .thisEvent, commit: true)
  } catch {
    failWithError("WRITE_FAILED")
  }
  guard let mapped = mapEKEvent(event) else {
    failWithError("ENCODING_FAILED")
  }
  writeJSON(
    HelperSuccessOutput(
      status: "ok",
      calendarMeta: calendarMetaList,
      defaultCalendarName: defaultCalName,
      events: [],
      event: mapped
    )
  )

case let .updateEvent(payload):
  guard let event = findEvent(
    eventStore,
    eventId: payload.eventId,
    baseEventId: payload.baseEventId,
    occurrenceAt: payload.occurrenceAt
  ) else {
    failWithError("EVENT_NOT_FOUND")
  }
  if !(event.calendar?.allowsContentModifications ?? false) {
    failWithError("READ_ONLY")
  }
  event.title = payload.title
  if let allDay = payload.allDay {
    event.isAllDay = allDay
  }
  event.startDate = fromEpochMillis(payload.startAt)
  event.endDate = fromEpochMillis(max(payload.endAt, payload.startAt + 60_000))
  if let notes = payload.notes {
    event.notes = notes
  }
  if let requestedCal = payload.calendarName, !requestedCal.isEmpty {
    let target = resolveTargetCalendar(eventStore, requestedName: requestedCal)
    if event.calendar?.calendarIdentifier != target.calendarIdentifier {
      event.calendar = target
    }
  }
  do {
    try eventStore.save(event, span: resolveSpan(payload.span), commit: true)
  } catch {
    failWithError("WRITE_FAILED")
  }
  guard let mapped = mapEKEvent(event) else {
    failWithError("ENCODING_FAILED")
  }
  writeJSON(
    HelperSuccessOutput(
      status: "ok",
      calendarMeta: calendarMetaList,
      defaultCalendarName: defaultCalName,
      events: [],
      event: mapped
    )
  )

case let .deleteEvent(payload):
  guard let event = findEvent(
    eventStore,
    eventId: payload.eventId,
    baseEventId: payload.baseEventId,
    occurrenceAt: payload.occurrenceAt
  ) else {
    failWithError("EVENT_NOT_FOUND")
  }
  if !(event.calendar?.allowsContentModifications ?? false) {
    failWithError("READ_ONLY")
  }
  do {
    try eventStore.remove(event, span: resolveSpan(payload.span), commit: true)
  } catch {
    failWithError("WRITE_FAILED")
  }
  writeJSON(
    HelperSuccessOutput(
      status: "ok",
      calendarMeta: calendarMetaList,
      defaultCalendarName: defaultCalName,
      events: [],
      event: nil
    )
  )
}
