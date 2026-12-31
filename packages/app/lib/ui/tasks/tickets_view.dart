// Tickets, the other view of the tasks page: what is open on GitHub and nobody has started. A ticket opens on GitHub or
// starts a task; nothing starts by itself. What could not be read is said, with when it was last read.
import 'dart:async';

import 'package:flutter/material.dart';

import '../../data/foreground.dart';
import '../../data/store.dart';
import '../../l10n/app_localizations.dart';
import '../../model/tickets.dart';
import '../../native/open_url.dart';
import '../common.dart';
import '../kit/kit.dart';
import '../workspace/home_data.dart';
import '../workspace/workspace_parts.dart';

class TicketsView extends StatefulWidget {
  const TicketsView({super.key, required this.h, required this.columns});
  final HomeData h;

  /// Room for the projects side by side.
  final bool columns;

  @override
  State<TicketsView> createState() => _TicketsViewState();
}

class _TicketsViewState extends State<TicketsView> {
  final _query = TextEditingController();
  final _starting = <String>{};
  List<ProjectTickets>? _projects;
  bool _busy = false, _failed = false;
  ForegroundTimer? _refresh;
  Timer? _soon;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addPostFrameCallback((_) => _load());
    _refresh = ForegroundTimer(const Duration(seconds: 30), _load);
  }

  @override
  void dispose() {
    _refresh?.cancel();
    _soon?.cancel();
    _query.dispose();
    super.dispose();
  }

  /// hq answers from what it keeps; [asked] has it read GitHub again.
  Future<void> _load({bool asked = false}) async {
    if (!mounted || _busy) return;
    setState(() => _busy = true);
    try {
      final value = await StoreScope.read(context).backend.tickets(refresh: asked);
      if (!mounted) return;
      setState(() {
        _projects = value;
        _failed = false;
      });
      _soon?.cancel();
      if (value.any((p) => p.reading)) _soon = Timer(const Duration(seconds: 3), _load);
    } catch (_) {
      if (mounted) setState(() => _failed = true);
    } finally {
      _busy = false;
      if (mounted) setState(() {});
    }
  }

  /// Once, however many times it is pressed; hq keeps it to one task as well.
  Future<void> _start(ProjectTickets p, OpenTicket t) async {
    final key = '${p.project}#${t.number}';
    if (!_starting.add(key)) return;
    setState(() {});
    final l = AppLocalizations.of(context), messenger = ScaffoldMessenger.of(context);
    final r = await StoreScope.read(context).backend.startTicket(p.project, t.number);
    if (!mounted) return;
    setState(() {
      _starting.remove(key);
      if (r != TicketStart.failed && r != TicketStart.refused) p.tickets.remove(t);
    });
    messenger
      ..clearSnackBars()
      ..showSnackBar(SnackBar(content: Text(switch (r) {
        TicketStart.started => l.ticketsStarted,
        TicketStart.existing => l.ticketsExisting,
        TicketStart.gone => l.ticketsGone,
        TicketStart.refused => l.ticketsRefused,
        TicketStart.failed => l.ticketsStartFailed,
      })));
    await _load();
  }

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context), k = Kit.of(context), h = widget.h, all = _projects;
    if (all == null) return _failed ? _noAnswer(l) : const KitSkeleton();
    final shown = [for (final p in all) if (h.project == null || p.project == h.project) p];
    final connected = [for (final p in shown) if (p.connected) p];
    final first = connected.any((p) => p.readAt == null && p.error == null);
    final q = _query.text.trim().toLowerCase();
    bool found(OpenTicket t) => q.isEmpty || t.title.toLowerCase().contains(q) || '#${t.number}'.contains(q);
    final lists = [
      for (final p in connected)
        if ([for (final t in p.tickets) if (found(t)) t] case final tickets when tickets.isNotEmpty) _project(l, p, [...tickets.where((t) => t.urgent), ...tickets.where((t) => !t.urgent)]),
    ];
    // The oldest of what is shown: nothing here is older than it says.
    final read = [for (final p in connected) ?p.readAt]..sort();
    final none = lists.isEmpty && !first && !_failed && connected.every((p) => p.error == null);
    final unread = connected.any((p) => p.more);
    return _spaced([
      if (_failed) _noAnswer(l),
      for (final e in TicketError.values)
        if ([for (final p in connected) if (p.error == e) p] case final failed when failed.isNotEmpty) _notRead(l, e, failed),
      if (connected.any((p) => p.tickets.isNotEmpty)) KitField(controller: _query, hint: l.ticketsSearch, icon: 'search', onChanged: (_) => setState(() {})),
      if (read.isNotEmpty)
        Align(
          alignment: AlignmentDirectional.centerStart,
          child: KitTap(
            key: const Key('tickets-refresh'),
            label: l.progressRefresh,
            onTap: _busy ? null : () => _load(asked: true),
            child: Row(mainAxisSize: MainAxisSize.min, children: [
              Flexible(child: Text(l.ticketsUpdated(homeWhen(l, read.first)), style: Kt.sub.copyWith(color: k.muted))),
              const SizedBox(width: 6),
              Ic('refresh', size: 20, color: k.muted),
            ]),
          ),
        ),
      if (first) const KitSkeleton(),
      if (shown.isNotEmpty && connected.isEmpty) KitNotice(title: l.ticketsNotConnected(shown.length)),
      if (shown.isEmpty) KitNotice(title: l.homeNoProjects),
      if (q.isNotEmpty && lists.isEmpty && connected.any((p) => p.tickets.isNotEmpty)) KitNotice(title: l.ticketsNotFound, body: unread ? l.ticketsMore : null)
      else if (none && connected.isNotEmpty) KitNotice(title: l.ticketsNone, body: unread ? l.ticketsNoneMore : l.ticketsNoneBody),
      if (widget.columns && lists.length > 1)
        Row(crossAxisAlignment: CrossAxisAlignment.start, spacing: 32, children: [
          for (final side in [0, 1]) Expanded(child: _spaced([for (final (i, x) in lists.indexed) if (i % 2 == side) x])),
        ])
      else
        ...lists,
    ]);
  }

  static Widget _spaced(List<Widget> children) => Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 24, children: children);

  /// hq itself did not answer; what was shown stays, with its time.
  Widget _noAnswer(AppLocalizations l) => KitNotice(state: KitState.stuck, title: l.ticketsLoadFailed, action: KitButton(l.progressRefresh, onTap: _busy ? null : _load));

  /// GitHub did not answer hq: why, for which projects, and what is shown in the meantime.
  Widget _notRead(AppLocalizations l, TicketError e, List<ProjectTickets> projects) {
    final names = projects.map((p) => widget.h.d.projectName(p.project)).join(', ');
    final read = [for (final p in projects) ?p.readAt]..sort();
    return KitNotice(
      key: ValueKey('tickets-${e.name}'),
      state: KitState.stuck,
      title: switch (e) {
        TicketError.signedOut => l.ticketsSignedOut,
        TicketError.noAccess => l.ticketsNoAccess,
        TicketError.limited => l.ticketsLimited,
        TicketError.failed => l.ticketsNotRead,
      },
      body: [
        names,
        if (e == TicketError.signedOut) l.ticketsSignIn,
        if (read.length < projects.length) l.ticketsNeverRead else l.ticketsShownFrom(homeWhen(l, read.first)),
      ].join('\n'),
      action: e == TicketError.limited ? null : KitButton(l.progressRefresh, onTap: _busy ? null : () => _load(asked: true)),
    );
  }

  Widget _project(AppLocalizations l, ProjectTickets p, List<OpenTicket> tickets) => KitSection(
    title: widget.h.project == null ? widget.h.d.projectName(p.project) : l.ticketsNotStarted,
    count: tickets.length,
    child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, spacing: 8, children: [
      KitList(children: [
        ShortRows(
          key: ValueKey('tickets:${p.project}:${widget.h.project}'),
          limit: widget.h.project == null ? 5 : 20,
          children: [
            for (final t in tickets) _TicketRow(key: ValueKey('ticket-${p.project}-${t.number}'), id: '${p.project}-${t.number}', ticket: t, onStart: _starting.contains('${p.project}#${t.number}') ? null : () => _start(p, t)),
          ],
        ),
      ]),
      if (p.more) Text(l.ticketsMore, style: Kt.sub.copyWith(color: Kit.of(context).muted)),
    ]),
  );
}

/// Pressing it opens the ticket on GitHub; the button starts it.
class _TicketRow extends StatelessWidget {
  const _TicketRow({super.key, required this.id, required this.ticket, required this.onStart});
  final String id;
  final OpenTicket ticket;
  final VoidCallback? onStart;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context), t = ticket, large = MediaQuery.textScalerOf(context).scale(1) >= 1.5;
    final start = KitButton(l.progressStart, key: Key('start-ticket-$id'), small: true, onTap: onStart);
    final row = Tooltip(
      message: l.ticketsOpen,
      child: KitRow(
        leading: const KitDisc(icon: 'open_in_new'),
        title: t.title,
        subSpans: [
          if (t.urgent) TextSpan(text: '${l.ticketsUrgent} · ', style: TextStyle(fontWeight: FontWeight.w600, color: Kit.of(context).red)),
          TextSpan(text: kitLine(['#${t.number}', if (t.createdAt != null) l.ticketsOpened(homeWhen(l, t.createdAt!))])),
        ],
        chevron: false,
        onTap: () => openExternalUrl(t.url),
      ),
    );
    if (large) return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [row, Padding(padding: const EdgeInsets.only(bottom: 12), child: start)]);
    return Row(children: [Expanded(child: row), const SizedBox(width: 12), start]);
  }
}
