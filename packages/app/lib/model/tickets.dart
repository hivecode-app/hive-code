// Open on GitHub and not started yet, per project, as hq last read it (packages/hq/src/tickets.ts).
import 'task_progress.dart' show taskRows;

enum TicketError {
  signedOut('signed_out'),
  noAccess('no_access'),
  limited('limited'),
  failed('failed');

  const TicketError(this.wire);
  final String wire;
}

class OpenTicket {
  const OpenTicket({required this.number, required this.title, required this.url, this.createdAt, this.urgent = false});
  final int number;

  /// Written on GitHub, by anyone: shown as text only.
  final String title;
  final String url;
  final DateTime? createdAt;
  final bool urgent;

  factory OpenTicket.fromJson(Map<String, dynamic> j) => OpenTicket(
    number: j['number'] as int,
    title: j['title'] as String,
    url: j['url'] as String,
    createdAt: _at(j['created_at']),
    urgent: j['priority'] == 0,
  );
}

class ProjectTickets {
  const ProjectTickets({required this.project, this.connected = true, this.readAt, this.error, this.reading = false, this.more = false, this.tickets = const []});
  final String project;

  /// It has a repo on GitHub.
  final bool connected;

  /// The last read that worked. With [error], [tickets] are from then; null = never read.
  final DateTime? readAt;
  final TicketError? error;
  final bool reading;

  /// The repo has more open tickets than hq reads.
  final bool more;
  final List<OpenTicket> tickets;

  factory ProjectTickets.fromJson(Map<String, dynamic> j) => ProjectTickets(
    project: j['project'] as String,
    connected: j['repo'] != null,
    readAt: _at(j['read_at']),
    error: j['error'] == null ? null : TicketError.values.where((e) => e.wire == j['error']).firstOrNull ?? TicketError.failed,
    reading: j['reading'] == true,
    more: j['more'] == true,
    tickets: taskRows(j['tickets']).map(OpenTicket.fromJson).toList(),
  );
}

/// existing: the ticket already had a task · gone: it is not open on GitHub any more · refused: hq answered that it did not start · failed: no answer, so not known.
enum TicketStart { started, existing, gone, refused, failed }

DateTime? _at(Object? ms) => ms is int ? DateTime.fromMillisecondsSinceEpoch(ms) : null;
