// What the pages of the new design share: the title with its tools, the filter by project, a task's row, what
// happened, and where each of them opens.
import 'package:flutter/material.dart';

import '../../data/store.dart';
import '../../l10n/app_localizations.dart';
import '../../model/models.dart';
import '../../model/task_progress.dart';
import '../chat/chat_screen.dart';
import '../common.dart';
import '../convs/convs_v2.dart' show whenV2;
import '../decision.dart';
import '../decisions/decisions_screen.dart' show DecisionText;
import '../kit/kit.dart';
import '../nav.dart';
import '../product/approval.dart' show showApproval;
import '../product/search_screen.dart';
import '../system_bar.dart' show LinkHint;
import '../tasks/task_screen.dart';
import 'home_data.dart';

/// The page's title. On a phone search and settings are here; on a desktop they are in the rail.
class WorkspaceHead extends StatelessWidget {
  const WorkspaceHead({super.key, required this.title, this.side, this.tools = const []});
  final String title;

  /// The space at its sides, when the page has its own.
  final double? side;

  /// What this page adds, before the other two.
  final List<Widget> tools;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context), wide = NavScope.of(context).wide;
    return Padding(
      padding: EdgeInsetsDirectional.fromSTEB(side ?? (wide ? 32 : 16), wide ? 20 : 8, wide ? side ?? 32 : 4, wide ? 6 : 0),
      child: Row(children: [
        Expanded(
          child: Row(children: [
            Flexible(child: Semantics(header: true, child: Text(title, style: Kt.h1.copyWith(color: Kit.of(context).text)))),
            const SizedBox(width: 10),
            const LinkHint(),
          ]),
        ),
        ...tools,
        if (!wide) ...[
          HeadButton('search', l.search, () => openProductSearch(context)),
          HeadButton('settings', l.settings, () => Nav.settings(context)),
        ],
      ]),
    );
  }
}

/// The projects, and what waits for him outside the one he chose. The choice is shared by the pages.
class ProjectFilter extends StatelessWidget {
  const ProjectFilter({super.key, required this.h, this.side, this.onChanged});
  final HomeData h;

  /// The space at its sides, when the page has its own.
  final double? side;
  final VoidCallback? onChanged;

  void _filter(AppStore store, String? project) {
    store.taskProject = project;
    store.touch();
    onChanged?.call();
  }

  @override
  Widget build(BuildContext context) {
    final store = StoreScope.of(context), k = Kit.of(context), l = AppLocalizations.of(context), elsewhere = h.elsewhere;
    final side = this.side ?? (NavScope.of(context).wide ? 32.0 : 16.0);
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      KitChipBar(
        padding: EdgeInsets.symmetric(horizontal: side, vertical: 2),
        children: [
          KitChip(l.homeAll, on: h.project == null, onTap: () => _filter(store, null)),
          for (final p in h.d.activeProjects)
            KitChip(p.name, key: ValueKey('filter:${p.id}'), on: h.project == p.id, clears: true, count: h.waitsOf(p.id).length, onTap: () => _filter(store, h.project == p.id ? null : p.id)),
        ],
      ),
      if (elsewhere != null)
        Padding(
          padding: EdgeInsets.symmetric(horizontal: side),
          child: KitTap(
            key: const Key('home-elsewhere'),
            onTap: () => _filter(store, h.d.project(elsewhere.project)?.id),
            child: Row(children: [
              Ic('front_hand', size: 18, color: k.youInk),
              const SizedBox(width: 8),
              Flexible(
                child: Text(isolateLtr(elsewhere.project == null ? l.homeAlso(waitTitle(elsewhere)) : l.homeAlsoIn(h.d.projectName(elsewhere.project!), waitTitle(elsewhere))), maxLines: 2, overflow: TextOverflow.ellipsis, style: Kt.sub.copyWith(fontWeight: FontWeight.w600, color: k.youInk)),
              ),
              const SizedBox(width: 4),
              Ic(chevronIcon(context), size: 20, color: k.youInk),
            ]),
          ),
        ),
    ]);
  }
}

class HomeTaskRow extends StatelessWidget {
  const HomeTaskRow({super.key, required this.h, required this.task, this.project = false});
  final HomeData h;
  final OpenTask task;

  /// The project is not said by what is around the row.
  final bool project;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context), d = h.d, t = task, progress = h.progress(t.id), since = h.sinceOf(t);
    final stage = switch (progress?.stage) {
      TaskStage.development => KitStage.development,
      TaskStage.review => KitStage.review,
      _ => null,
    };
    return KitTaskRow(
      title: t.title,
      state: h.stateOf(t),
      project: project && t.project.isNotEmpty ? d.projectName(t.project) : null,
      who: t.worker == null ? null : kitWho(l, d, t.worker!, stage: stage),
      gender: t.worker == null ? Gender.f : d.who(t.worker!).gender,
      since: since == null ? null : l.homeSince(homeWhen(l, since)),
      why: t.reason,
      onTap: () => openTaskPage(context, t.id, progress ?? TaskProgress(id: t.id, title: t.title, project: t.project, worker: t.worker, openedBy: t.openedBy)),
    );
  }
}

class HomeEventRow extends StatelessWidget {
  const HomeEventRow({super.key, required this.h, required this.event, required this.onTap});
  final HomeData h;
  final HomeEvent event;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context), k = Kit.of(context), e = event;
    final project = h.project == null && e.project?.isNotEmpty == true ? h.d.projectName(e.project!) : null;
    final when = homeWhen(l, e.at);
    return KitRow(
      leading: KitDisc(state: e.kind),
      title: plainWords(e.title),
      chevron: false,
      onTap: onTap,
      subSpans: [
        if (project != null) TextSpan(text: '${kitLine([project])} · '),
        if (e.kind == KitState.done)
          TextSpan(text: '${l.homeFinished} ${daysAgo(e.at, CompanyTime.now()) == 0 ? l.homeAt(when) : when}')
        else ...[
          TextSpan(text: e.kind == KitState.you ? l.needsYou : l.stuck, style: TextStyle(fontWeight: FontWeight.w600, color: e.kind.ink(k))),
          TextSpan(text: ' ${l.homeSince(when)}'),
        ],
      ],
    );
  }
}

class HeadButton extends StatelessWidget {
  const HeadButton(this.icon, this.label, this.onTap, {super.key});
  final String icon, label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) => Tooltip(
    message: label,
    excludeFromSemantics: true,
    child: KitTap(radius: 24, label: label, onTap: onTap, child: SizedBox(width: kKitTouch, child: Ic(icon, size: 24, color: Kit.of(context).text))),
  );
}

PendingAnswer? pendingOf(AppStore store, WaitItem w) => store.decision(w.askId, w.id) ?? store.pending(w.id);

/// What he chose on a card, where its buttons were.
Widget chosenLine(AppStore store, PendingAnswer p) => DecisionLine(icon: pendingIcon(p), text: pendingLine(p), onUndo: undoOf(store, p));

/// What it is about: the task, and for a release or an approval the worker's own words for what goes out.
String waitTitle(HomeWait w) => w.item.kind == WaitKind.go ? waitSubject(w.item) : w.task ?? waitSubject(w.item);

/// What is asked, in one line of plain words.
String waitSubject(WaitItem w) => plainWords(DecisionText.of(w).headline);

/// A worker's markup as plain text: the card shows words, and the page behind it shows the rest.
String plainWords(String s) => s.replaceAll(RegExp(r'\*\*|`'), '').replaceAll(RegExp(r'\n{2,}'), '\n').trim();

/// "15:40" today, "yesterday", else the date.
String homeWhen(AppLocalizations l, DateTime at) {
  final now = CompanyTime.now();
  return daysAgo(at, now) == 1 ? l.homeYesterday : whenV2(at, now);
}

Widget checkButton(BuildContext context, WaitItem w, {bool primary = true, bool icon = true}) {
  final l = AppLocalizations.of(context), release = w.action == 'release';
  return KitButton(
    release ? l.homeCheckRelease : l.homeCheckApprove,
    icon: !icon ? null : release ? 'rocket_launch' : 'fact_check',
    kind: primary ? KitButtonKind.primary : KitButtonKind.tonal,
    onTap: () => showApproval(context, w),
  );
}

Widget stuckPersonRow(BuildContext context, HomeData h, String id) {
  final d = h.d, l = AppLocalizations.of(context), who = d.who(id), presence = d.presence[id], project = d.projectOf(id);
  return KitTaskRow(
    title: who.name,
    state: KitState.stuck,
    project: h.project == null && project != null ? d.projectName(project) : null,
    gender: who.gender,
    since: presence?.stuckSince == null ? null : l.homeSince(homeWhen(l, presence!.stuckSince!)),
    why: presence?.currentTask ?? presence?.activity,
    onTap: d.canChat(id) ? () => Nav.chat(context, id) : null,
  );
}

/// What waits for him opens where it was asked: the conversation, at the question.
void openTalk(BuildContext context, WaitItem w) {
  if (w.kind == WaitKind.login) return Nav.handoff(context, w);
  if (!StoreScope.read(context).data!.canChat(w.from)) return Nav.waitItem(context, w);
  if (w.askId case final ask?) ChatScreen.pendingTarget[w.from] = ask;
  Nav.chat(context, w.from);
}

void openTaskPage(BuildContext context, int id, [TaskProgress? initial]) => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => ProductTaskScreen(id: id, initial: initial)));

void openEvent(BuildContext context, HomeData h, HomeEvent e) {
  if (e.wait case final wait?) return openTalk(context, wait);
  if (e.task case final id?) return openTaskPage(context, id, h.progress(id) ?? TaskProgress(id: id, title: e.title, project: e.project, worker: e.who));
}

void openEvents(BuildContext context, String title, HomeData h, List<HomeEvent> events) => showKitSheet<void>(
  context,
  title: title,
  children: [
    const SizedBox(height: 8),
    for (final e in events)
      Builder(
        builder: (sheet) => HomeEventRow(
          h: h,
          event: e,
          onTap: () {
            Navigator.pop(sheet);
            openEvent(context, h, e);
          },
        ),
      ),
  ],
);

/// The first [limit] of a long group, and "12 more" that opens the rest in place. With [spacing] they are cards;
/// without it, rows of one card.
class ShortRows extends StatefulWidget {
  const ShortRows({super.key, required this.children, this.limit = 5, this.spacing});
  final List<Widget> children;
  final int limit;
  final double? spacing;

  @override
  State<ShortRows> createState() => _ShortRowsState();
}

class _ShortRowsState extends State<ShortRows> {
  bool _all = false;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context), more = widget.children.length - widget.limit;
    final shown = [
      ..._all || more <= 1 ? widget.children : widget.children.take(widget.limit),
      if (more > 1 && !_all)
        KitTap(
          onTap: () => setState(() => _all = true),
          child: Row(mainAxisSize: MainAxisSize.min, children: [
            Text(AppLocalizations.of(context).progressMore(more), style: Kt.strong.copyWith(color: k.text)),
            const SizedBox(width: 4),
            Ic('expand_more', size: 20, color: k.muted),
          ]),
        ),
    ];
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: widget.spacing ?? 0,
      children: [for (final (i, c) in shown.indexed) ...[if (i > 0 && widget.spacing == null) Divider(height: 1, thickness: 1, color: k.line), c]],
    );
  }
}
