import '../../l10n/app_localizations.dart';
import '../product/approval.dart' show showApproval;
import '../product/product_theme.dart';
import 'package:agent_company/l10n/ui_copy.dart';
// The conversation screen (chat.md, mockup screens 3 and 4). One conversation per worker;
// shifts are a divider, not a new chat.
import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import '../../data/backend.dart';
import '../../data/error_report.dart';
import '../../data/store.dart';
import '../../model/models.dart';
import '../../model/task_progress.dart';
import '../../theme/tokens.dart';
import '../common.dart';
import '../selection.dart';
import '../convs/conversations_screen.dart';
import '../tasks/task_screen.dart' show ProductTaskScreen;
import 'chat_scroll.dart';
import 'composer.dart';
import 'conversation_pages.dart';
import 'conversation_tasks.dart';
import 'items.dart';
import '../media/files_screen.dart';
import 'markdown.dart';
import 'talk_through.dart';
import '../system_bar.dart' show LinkHint;
import '../workspace/manager_button.dart';

class ChatScreen extends StatefulWidget {
  const ChatScreen({super.key, required this.identityId, this.embedded = false});
  final String identityId;

  /// Desktop main column: no back arrow, no system chrome.
  final bool embedded;

  /// A quote (or just "focus the composer") handed over by home/notifications before opening.
  static final Map<String, Quote?> pendingQuote = {};

  /// What to show when the conversation opens: a question or GO by its askId ("מחכה לך" leads to its message),
  /// or a message by its id ("ביקשת" leads to the answer).
  static final Map<String, String> pendingTarget = {};

  /// The start of that message, for when it is on screen under another id (an answer that streamed in).
  static final Map<String, String> pendingTargetText = {};

  /// Conversations whose target is lit for a moment once it is on screen (a message reached from a tool's details).
  static final Set<String> pendingFlash = {};
  static final Set<String> pendingSource = {};

  @override
  State<ChatScreen> createState() => _ChatScreenState();
}

class _ChatScreenState extends State<ChatScreen> {
  final controller = TextEditingController();
  final focus = FocusNode();
  final scroll = ChatScrollController();
  Quote? quote;
  String? selected;
  bool searching = false;
  String query = '';
  int match = 0;
  bool showJump = false;

  /// Messages to him he has not read: the number on the arrow, the same as on the conversation's row.
  int _unread = 0;

  /// They are all above the screen (he sent a message, and the view went over them to the end): the arrow points up.
  bool _unreadAbove = false;

  /// The desktop's tabs over the conversation (a-he-chat-desktop): 0 the chat, 1 its tasks, 2 its notes.
  int _tab = 0;

  /// Beside the list: the conversation's panel (320) instead of its task column (280).
  bool _info = false;

  /// Task refs in the conversation the task list did not have when last read: read again once for them.
  Set<Object> _askedFor = const {};

  @override
  void initState() {
    super.initState();
    scroll.addListener(_lookSoon);
  }

  bool _lookDue = false;

  /// After the frame, when the rows are where he sees them.
  void _lookSoon() {
    if (_lookDue) return;
    _lookDue = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _lookDue = false;
      _look();
    });
  }

  /// What is on screen now: the messages that appeared are read, and the arrow ("למטה") shows when he is well above the
  /// end, or with the count of the ones he has not reached.
  void _look() {
    final chat = _store?.data?.chats[widget.identityId];
    if (!mounted || !scroll.hasClients) return;
    var unread = 0;
    var above = false;
    if (chat != null) {
      // Under another screen or a sheet he does not see it.
      if (_front) _backend?.messagesInView(widget.identityId, [for (final m in chat.unseen) if (_isRead(_place(m.id))) m]);
      unread = chat.unread.length;
      above = unread > 0 && _unreadBelow(chat).isEmpty;
    }
    final up = !scroll.atEnd && scroll.fromEnd > 240 || unread > 0;
    if (up != showJump || unread != _unread || above != _unreadAbove) {
      setState(() {
        showJump = up;
        _unread = unread;
        _unreadAbove = above;
      });
    }
  }

  /// Where a row is on the screen, and the screen's height; null when it is not built (far from the screen).
  ({double top, double bottom, double height})? _place(String key) {
    final box = _rowKeys[key]?.currentContext?.findRenderObject();
    final view = scroll.hasClients ? scroll.position.context.notificationContext?.findRenderObject() : null;
    if (box is! RenderBox || view is! RenderBox || !box.attached || !box.hasSize || !view.hasSize) return null;
    final top = box.localToGlobal(Offset.zero, ancestor: view).dy;
    return (top: top, bottom: top + box.size.height, height: view.size.height);
  }

  /// A message is read once its end was on screen, or once it filled the screen.
  static bool _isRead(({double top, double bottom, double height})? at) =>
      at != null && (at.bottom > 20 && at.bottom <= at.height + 1 || at.top <= 1 && at.bottom >= at.height - 1);

  List<TextMsg> _unreadBelow(Conversation chat) {
    final unread = chat.unread;
    if (unread.isEmpty) return unread;
    int? last;
    bool isBelow(TextMsg m) {
      final at = _place(m.id);
      if (at != null) return at.bottom > at.height + 1;
      last ??= _lastOnScreen();
      return (_entryIndex[m.id] ?? -1) > last!;
    }

    return unread.where(isBelow).toList();
  }

  int _lastOnScreen() {
    var last = -1;
    for (final key in _rowKeys.keys) {
      final at = _place(key), i = _entryIndex[key] ?? -1;
      if (at != null && at.top < at.height && at.bottom > 0 && i > last) last = i;
    }
    return last;
  }

  /// The arrow: the next message below that he has not read, or the first one he went over; with none, the end.
  void _toNext() {
    final chat = _store?.data?.chats[widget.identityId];
    final below = chat == null ? const <TextMsg>[] : _unreadBelow(chat), last = _lastOnScreen();
    for (final m in below) {
      for (final id in [m.firstId ?? m.id, m.id]) {
        if ((_entryIndex[id] ?? -1) > last) return setState(() => _goTo = id);
      }
    }
    if (below.isEmpty && chat?.unread.firstOrNull != null) {
      final m = chat!.unread.first;
      return setState(() => _goTo = m.firstId ?? m.id);
    }
    _toBottom();
  }

  /// This screen is the one in front.
  bool _front = true;

  /// He just came to the conversation (it opened, the app is back in front): with something unread, the "חדש" line goes
  /// before it, and a view that was at the end opens there. A history that lands meanwhile keeps the line where it is.
  bool _arriving = true;
  bool _readKnown = false;

  /// Everything up to here was read when he came; the line is before the first message after it.
  DateTime? _newSince;

  /// The row to bring near the top at the next build.
  String? _goTo;

  void _onLooking() {
    if (mounted && _backend!.looking.value) setState(() => _arriving = true);
  }

  void _arrive(Conversation chat) {
    var loaded = false;
    if (!identical(chat, _seenChat) || _readKnown != (chat.readAt != null)) {
      _seenChat = chat;
      _readKnown = chat.readAt != null;
      loaded = true;
    }
    if (!_arriving && !loaded || !_readKnown) return;
    // What an earlier visit had new is not new now, also when this visit's messages land only with the next load.
    if (_arriving) _newSince = null;
    final jump = _arriving || !_unreadAbove; // a reconnect does not pull him back to what he went over
    final came = _newSince == null;
    _arriving = false;
    final first = chat.unread.firstOrNull;
    if (first == null) return;
    if (came) _newSince = chat.readAt;
    if (jump && scroll.atEnd && _target == null) _goTo = came ? _kNew : first.firstId ?? first.id;
  }

  /// The item the line goes before.
  String? _firstNew(Conversation chat) {
    final since = _newSince;
    if (since == null) return null;
    TextMsg? first;
    for (final m in chat.items) {
      if (m is TextMsg && m.sentAt != null && m.sentAt!.isAfter(since) && (first == null || m.sentAt!.isBefore(first.sentAt!))) first = m;
    }
    return first == null ? null : first.firstId ?? first.id;
  }

  bool _opened = false;
  Backend? _backend;
  AppStore? _store;
  Conversation? _seenChat;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final store = StoreScope.read(context);
    // This runs on every store change. Opening the conversation (a fetch that replaces it) belongs
    // to the first time only: doing it here every time refetched in a loop, dropped messages just
    // sent and kept the CPU busy.
    _backend = store.backend;
    _store = store;
    if (!_opened) {
      _opened = true;
      final chat = store.data?.chats[widget.identityId];
      if (chat != null && controller.text.isEmpty && chat.draft.isNotEmpty) controller.text = chat.draft;
      store.backend.looking.addListener(_onLooking);
      store.backend.showConversation(widget.identityId);
      store.backend.openConversation(widget.identityId);
    }
    if (ChatScreen.pendingQuote.containsKey(widget.identityId)) {
      quote = ChatScreen.pendingQuote.remove(widget.identityId);
      WidgetsBinding.instance.addPostFrameCallback((_) => focus.requestFocus());
    }
    final target = ChatScreen.pendingTarget.remove(widget.identityId);
    final targetText = ChatScreen.pendingTargetText.remove(widget.identityId);
    if (target != null) {
      _target = target;
      _targetText = targetText;
      _targetSince = DateTime.now();
      _flashNext = ChatScreen.pendingFlash.remove(widget.identityId);
      if (ChatScreen.pendingSource.remove(widget.identityId)) {
        _sourceLoading = true;
        WidgetsBinding.instance.addPostFrameCallback((_) async {
          try {
            await store.backend.openConversation(widget.identityId);
            final found = await store.backend.revealMessage(widget.identityId, target);
            if (mounted) setState(() { _sourceMissing = !found; _sourceLoading = false; _target = found ? target : null; _targetSince = DateTime.now(); _flashNext = found; });
          } catch (_) { if (mounted) setState(() { _sourceMissing = true; _sourceLoading = false; _target = null; }); }
        });
      }
    }
  }

  /// The card or message to bring into view (an askId or a message id), until it is on screen.
  bool _sourceMissing = false, _sourceLoading = false;
  String? _target;
  String? _targetText;

  /// The id of the item [_target] found, as of the last build.
  String? _targetId;

  /// When the target was asked for: one the history never brings is dropped after a while, so it can't pull
  /// the view away later, in the middle of his reading.
  DateTime _targetSince = DateTime.now();

  /// The item [_target] names in the conversation now; the last one, when the text matches more than one.
  String? _targetItem(Conversation chat) {
    final t = _target;
    if (t == null) return null;
    final start = _targetText == null ? null : _snippet(_targetText!);
    final streamed = chat.refs[t]?.textRef;
    bool hit(ChatItem i) => switch (i) {
          AskCard() => i.askId == t || i.id == t,
          UserMsg() || TextMsg() || InternalMsg() => i.id == t || i.id == 'msg:$t' || streamed != null && i.id == 't:$streamed',
          _ => false,
        };
    bool byText(ChatItem i) => start != null && start.isNotEmpty && (i is TextMsg || i is UserMsg || i is InternalMsg) && _snippet(_textOf(i)).startsWith(start);
    return (chat.items.where(hit).lastOrNull ?? (_sourceLoading ? null : chat.items.where(byText).lastOrNull))?.id;
  }

  /// A message's start, spaces folded and an ellipsis dropped: what a cut copy (hq's 300) and the whole share.
  static String _snippet(String s) {
    final t = s.replaceAll(RegExp(r'\s+'), ' ').replaceAll(RegExp(r'…$'), '').trim();
    return t.length > 60 ? t.substring(0, 60) : t;
  }
  /// The newest row above the anchor (chat_scroll.dart): the history grows up from it, and what is newer
  /// grows down below it. Null: not placed yet, at the end.
  String? _centerLast;

  /// The anchor just above the rows still changing at the end (the live line, a reply streaming in, a tool
  /// running): from here on they grow below it, and what he reads stays put.
  String _endAnchor(List<_Entry> rows) {
    var i = rows.length - 1;
    while (i > 0 && _changing(rows[i - 1])) {
      i--;
    }
    return i == 0 ? _kTop : rows[i - 1].key;
  }

  static bool _changing(_Entry e) => switch (e.item) {
        TextMsg(streaming: true) => true,
        ToolGroup(outcome: Outcome.running) => true,
        _ => false,
      };

  /// How many rows are above the anchor.
  int _split(List<_Entry> rows) {
    final k = _centerLast;
    if (k == _kTop) return 0;
    // A single line between workers that became a folded run is the run now.
    final i = k == null ? null : _entryIndex[k] ?? _entryIndex['\u0000run:$k'];
    if (i != null) return i + 1;
    _centerLast = _endAnchor(rows);
    return _split(rows);
  }

  final _rowKeys = <String, GlobalKey>{};

  /// What each card showed at the last build: open, answered, replaced, a decision on its way.
  Map<String, (AskState, String?, bool, bool)> _cardLooks = const {};

  /// A card on screen that changed since the last build (answered, here or elsewhere).
  bool _holdChangedCard(List<_Entry> rows, Map<String, (AskState, String?, bool, bool)> looks) {
    for (final MapEntry(:key, :value) in looks.entries) {
      final before = _cardLooks[key];
      if (before != null && before != value && _holdCard(rows, key, tapped: value.$4)) return true;
    }
    return false;
  }

  /// The anchor goes right above a card on screen, at the place its top is now, so it folds or opens in place
  /// and nothing above it moves. Below the anchor a card keeps its top anyway; at the end the view follows
  /// the end, as everywhere. One he [tapped] an answer on with its top above the screen (a long question) comes to the top of the screen: folded where it was, it would be out of sight.
  bool _holdCard(List<_Entry> rows, String key, {bool tapped = false}) {
    if (!scroll.hasClients || scroll.atEnd) return false;
    final t = _entryIndex[key];
    if (t == null || !tapped && t >= _split(rows)) return false;
    final box = _rowKeys[key]?.currentContext?.findRenderObject();
    final view = scroll.position.context.notificationContext?.findRenderObject();
    if (box is! RenderBox || view is! RenderBox || !box.attached || !box.hasSize || !view.hasSize) return false;
    var top = box.localToGlobal(Offset.zero, ancestor: view).dy;
    final h = view.size.height;
    if (tapped && top < 0 && top + box.size.height > 0) {
      top = 0;
    } else if (t >= _split(rows)) {
      return false;
    }
    if (top < 0 || top >= h || h <= 0) return false;
    _centerLast = t == 0 ? _kTop : rows[t - 1].key;
    scroll.showAnchor(pixels: h - top, relayout: false);
    WidgetsBinding.instance.addPostFrameCallback((_) => scroll.settle());
    return true;
  }

  void _anchorAt(List<_Entry> rows, int t) {
    _centerLast = t == 0 ? _kTop : rows[t - 1].key;
    scroll.showAnchor(fraction: 0.8, relayout: false);
    WidgetsBinding.instance.addPostFrameCallback((_) => scroll.settle());
  }

  /// Brings the sought row into view in one jump: the anchor goes right above it, and the view puts it a
  /// fifth of the screen from the top (chat_scroll.dart). It is built at once, however far up it is.
  void _showTarget(List<_Entry> rows) {
    final id = _targetId!;
    final t = _entryIndex[_groupOf[id] ?? id];
    if (t == null) return;
    _anchorAt(rows, t);
    final lit = _flashNext ? id : null;
    _target = null;
    _flashNext = false;
    if (lit != null) {
      // Lit for a moment, so the eye finds the card it was brought to (#258).
      _flash = lit;
      Future.delayed(const Duration(milliseconds: 1200), () {
        if (mounted && _flash == lit) setState(() => _flash = null);
      });
    }
  }

  @override
  void didUpdateWidget(covariant ChatScreen old) {
    super.didUpdateWidget(old);
    if (old.identityId != widget.identityId) {
      final store = StoreScope.read(context);
      store.backend.closeConversation(old.identityId);
      store.backend.showConversation(widget.identityId);
      final chat = store.data?.chats[widget.identityId];
      _seenChat = null;
      _arriving = true;
      _newSince = null;
      _goTo = null;
      store.backend.openConversation(widget.identityId);
      controller.text = chat?.draft ?? '';
      quote = ChatScreen.pendingQuote.remove(widget.identityId);
      selected = null;
      searching = false;
      _tab = 0;
      _scrolledToHit = null;
      _rowCache.clear();
      _rowKeys.clear();
      _cardLooks = const {};
      _centerLast = null;
      scroll.showEnd();
    }
  }

  @override
  void dispose() {
    _backend?.looking.removeListener(_onLooking);
    _backend?.closeConversation(widget.identityId);
    // Typing doesn't notify the store; leaving the chat does, so the list shows the draft.
    final store = _store;
    if (store != null) Future.microtask(store.touch);
    controller.dispose();
    focus.dispose();
    scroll.dispose();
    super.dispose();
  }

  /// To the end: a short way glides there; from far up it is one jump, with the anchor back at the end.
  void _toBottom() {
    if (!scroll.hasClients) return;
    if (scroll.fromEnd < scroll.position.viewportDimension * 2) {
      // Text that grew on the way moved the end: from where the glide stops, the rest is one step.
      // Stopped by his finger on the way, it stays where he stopped it.
      scroll.animateTo(scroll.position.minScrollExtent, duration: const Duration(milliseconds: 200), curve: Curves.easeOut).then((_) {
        if (mounted && scroll.hasClients && scroll.fromEnd < 120 && !scroll.held) scroll.showEnd();
      });
      return;
    }
    setState(() => _centerLast = null);
    scroll.showEnd();
  }

  /// The card the banner names, wherever it is in the history: the list is lazy, so a card far up is not
  /// built yet and has no context to scroll to. Seek it like a target from "מחכה לך", and light it (#258).
  /// A GO opens its approval whole, over the card it brought into view (#1499); a question opens its details.
  void _toAsk(AskCard card) {
    setState(() {
      _target = card.id;
      _targetText = null;
      _targetSince = DateTime.now();
      _flashNext = true;
    });
    final wait = card is GoCard ? StoreScope.read(context).data?.waiting.where((w) => w.askId != null && w.askId == card.askId).firstOrNull : null;
    if (wait != null) showApproval(context, wait).ignore();
  }

  /// The card lit for a moment after the banner brought it into view.
  String? _flash;
  bool _flashNext = false;

  Future<void> _stop(Conversation chat, Identity who) async {
    final store = StoreScope.read(context);
    final cmd = chat.live.runningCommand;
    if (cmd != null) {
      // Stopping mid deploy.sh or a migration cannot be undone: ask first (chat.md §3).
      final p = context.p;
      final ok = await showDialog<bool>(
        context: context,
        builder: (ctx) => AlertDialog(
          backgroundColor: p.surface,
          content: Rich(UiCopy.copy.stopDuring(cmd), style: T.body.copyWith(color: p.text)),
          actions: [
            TextButton(onPressed: () => Navigator.pop(ctx, false), child: Text(UiCopy.copy.continue2, style: T.button.copyWith(color: p.text2))),
            TextButton(onPressed: () => Navigator.pop(ctx, true), child: Text(UiCopy.copy.stop2, style: T.button.copyWith(color: p.urgent, fontWeight: FontWeight.w700))),
          ],
        ),
      );
      if (ok != true) return;
    }
    await store.stop(widget.identityId);
  }

  void _quoteItem(ChatItem it, CompanyData d) {
    final (author, text) = switch (it) {
      UserMsg() => (UiCopy.copy.you, it.text),
      TextMsg() => (d.who(widget.identityId).name, it.text),
      AskCard() => (d.who(it.from).name, it.question),
      _ => (d.who(widget.identityId).name, ''),
    };
    // Quoting an open question answers it (#55).
    final askId = it is AskCard && it.state == AskState.open ? it.askId : null;
    setState(() {
      quote = Quote(author: author, text: (it is AskCard ? it.headline ?? text : text).split('\n').first, itemId: it.id, askId: askId, go: it is GoCard);
      selected = null;
    });
    focus.requestFocus();
  }

  /// Part of a message: the long press on a bubble is the message's own (select, quote), so its text
  /// opens in a sheet where a long press selects words, with handles and the copy/select-all menu.
  void _selectText(ChatItem it) {
    final text = _textOf(it);
    setState(() => selected = null);
    final p = context.p;
    showModalBottomSheet(
      context: context,
      isScrollControlled: true,
      backgroundColor: p.surface,
      showDragHandle: true,
      builder: (ctx) => SafeArea(
        child: ConstrainedBox(
          constraints: BoxConstraints(maxHeight: MediaQuery.sizeOf(ctx).height * 0.8),
          child: SingleChildScrollView(
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
            child: CopySelectionArea(child: Markdown(text)),
          ),
        ),
      ),
    );
  }

  String _textOf(ChatItem it) => switch (it) { UserMsg() => it.text, TextMsg() => it.text, AskCard() => it.question, InternalMsg() => it.body, _ => '' };

  @override
  Widget build(BuildContext context) => ChatTasksBuilder(builder: (context, tasks, _) => _build(context, tasks));

  Widget _build(BuildContext context, List<TaskProgress>? allTasks) {
    UiCopy.watch(context);
    final store = StoreScope.of(context);
    final d = store.data;
    final p = context.p;
    if (d == null) return const SizedBox.shrink();
    final chat = d.chats[widget.identityId] ?? Conversation(identityId: widget.identityId, items: []);
    _front = ModalRoute.isCurrentOf(context) ?? true;
    _arrive(chat);
    final who = d.who(widget.identityId);
    final presence = d.presence[widget.identityId] ?? const Presence(status: WorkerStatus.free);
    final superseded = supersededGos(chat.items);
    final open = chatDecisions(d, chat, superseded: superseded, pending: (a) => store.decision(a.askId, a.id) != null);
    _targetId = _targetItem(chat);
    if (_targetId == null && _target != null && DateTime.now().difference(_targetSince) > const Duration(seconds: 15)) _target = null;

    // Search: local over loaded items (hq FTS replaces this when it ships, chat.md §6).
    final hits = query.isEmpty ? <String>[] : [for (final it in chat.items) if (_textOf(it).contains(query)) it.id];
    if (match >= hits.length) match = hits.isEmpty ? 0 : hits.length - 1;

    final hitId = hits.isEmpty ? null : hits[hits.length - 1 - match];
    if (hitId == null) _scrolledToHit = null;
    // Rows are built lazily: only what is on screen. With thousands of items, building every row
    // on each store change (every streaming token) was the main cost of a frame.
    final rows = _entries(chat);
    // A message inside a folded run (the target of a tap, or a search hit) opens its run.
    for (final id in [_targetId, hitId]) {
      if (id != null && _groupOf[id] != null) _openGroups.add(_groupOf[id]!);
    }
    final looks = {
      for (final a in chat.items.whereType<AskCard>()) a.id: (a.state, a.answer, superseded.contains(a.id), store.decision(a.askId, a.id) != null),
    };
    if (_targetId != null && _target != null) {
      _showTarget(rows);
    } else if (_goTo != null && _entryIndex[_goTo] != null) {
      _anchorAt(rows, _entryIndex[_goTo]!);
    } else if (_holdChangedCard(rows, looks)) {
      // A card that folds (an answer, here or elsewhere) keeps its top where it was.
    } else if (scroll.atEnd && !scroll.held && rows.length - _split(rows) > 40) {
      // At the end, a long run below the anchor goes back above it: nothing moves, the view follows the end.
      _centerLast = _endAnchor(rows);
    }
    _goTo = null;
    _cardLooks = looks;
    final split = _split(rows);
    _lookSoon();
    final convTasks = allTasks == null ? null : conversationTasks(allTasks, widget.identityId);
    _taskCards = _resolveCards(chat, allTasks);
    _checkRowDeps([Theme.of(context), MediaQuery.textScalerOf(context), chat, d, _targetId, Localizations.localeOf(context)]);
    final selectedItem = selected == null ? null : chat.items.where((i) => i.id == selected).firstOrNull;

    Widget header({bool wide = false, bool besideList = false}) => selectedItem != null
        ? _SelectionBar(
            onClose: () => setState(() => selected = null),
            onQuote: () => _quoteItem(selectedItem, d),
            onCopy: () {
              Clipboard.setData(ClipboardData(text: _textOf(selectedItem)));
              setState(() => selected = null);
            },
            onWhy: () {
              _quoteItem(selectedItem, d);
              controller.text = UiCopy.copy.why;
            },
            onSelectText: widget.embedded ? null : () => _selectText(selectedItem),
          )
        : searching
            ? _SearchBar(
                count: hits.length,
                index: match,
                onChanged: (q) => setState(() {
                  query = q;
                  match = 0;
                }),
                onUp: () => setState(() => match = (match + 1).clamp(0, hits.isEmpty ? 0 : hits.length - 1)),
                onDown: () => setState(() => match = (match - 1).clamp(0, hits.isEmpty ? 0 : hits.length - 1)),
                onClose: () => setState(() {
                  searching = false;
                  query = '';
                }),
              )
            : _ChatBar(
                who: who,
                presence: presence,
                chat: chat,
                team: d.teamOf(widget.identityId),
                embedded: widget.embedded,
                wide: wide,
                tab: _tab,
                openTasks: convTasks?.where(isOpenTask).length,
                onTab: (t) => setState(() {
                  _tab = t;
                  _arriving = t == 0;
                }),
                onInfo: besideList ? () => setState(() => _info = !_info) : null,
                infoOpen: _info,
                onStop: () => _stop(chat, who),
                onSearch: () => setState(() {
                  searching = true;
                  _tab = 0;
                }),
                onMenu: (v) {
                  switch (v) {
                    case 'search':
                      setState(() {
                        searching = true;
                        _tab = 0;
                      });
                    case 'files':
                      Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => WithManager.page(child: FilesScreen(chat: widget.identityId))));
                    case 'stop':
                      _stop(chat, who);
                    case 'mute':
                      pickMute(context, widget.identityId);
                    default:
                      break;
                  }
                },
              );

    // Desktop keeps lines readable: messages in a 780px column (mockup `.dmain .msgs`).
    Widget rowAt(int index) {
      final e = rows[index];
      final row = _row(context, e, chat, d, superseded, hitId);
      // Desktop: text selects with the mouse like a page (APP-SPEC §3, #55). The phone
      // selects a whole message with a long press and copies it from the top bar, or
      // picks part of it in "בחירת טקסט" (_selectText).
      Widget w = Center(child: ConstrainedBox(constraints: const BoxConstraints(maxWidth: 780), child: widget.embedded ? CopySelectionArea(child: row) : row));
      // A row keeps its state (an open tool group, a card's details) when the anchor moves past it and it
      // goes over to the other sliver.
      w = KeyedSubtree(key: _rowKeys.putIfAbsent(e.key, GlobalKey.new), child: w);
      // A touch on a card (its details open, an answer) puts the anchor above it first: whatever it does to
      // its height, it does it below its top.
      if (e.item is AskCard) {
        w = Listener(
          onPointerDown: (_) {
            if (_holdCard(rows, e.key)) setState(() {});
          },
          child: w,
        );
      }
      return KeyedSubtree(key: ValueKey(e.key), child: w);
    }

    List<Widget> conversation() => [
      if (_sourceMissing) Semantics(liveRegion: true, child: Padding(padding: const EdgeInsets.all(12), child: Text(AppLocalizations.of(context).progressSourceMissing))),
      if (presence.finished != null && selectedItem == null) _FinishedBar(who: who, work: presence.finished!),
      if (open.isNotEmpty && selectedItem == null) _PinBar(open: open, onTap: () => _toAsk(open.first)),
      Expanded(
        child: Container(
          color: p.chatBg,
          child: Stack(children: [
            NotificationListener<ScrollMetricsNotification>(
              onNotification: (_) {
                _lookSoon();
                return false;
              },
              child: CustomScrollView(
              controller: scroll,
              reverse: true,
              center: _kCenter,
              slivers: [
                const SliverToBoxAdapter(child: SizedBox(height: 12)),
                // Below the anchor: what came after it, oldest first, growing down.
                SliverList(
                  delegate: SliverChildBuilderDelegate(
                    (context, i) => rowAt(split + i),
                    childCount: rows.length - split,
                    findChildIndexCallback: (key) {
                      final i = _entryIndex[(key as ValueKey<String>).value];
                      return i == null || i < split ? null : i - split;
                    },
                  ),
                ),
                // The anchor and the history above it, newest first, growing up.
                SliverList(
                  key: _kCenter,
                  delegate: SliverChildBuilderDelegate(
                    (context, i) => rowAt(split - 1 - i),
                    childCount: split,
                    // Rows keep their element (and state, like an open tool group) when new ones arrive.
                    findChildIndexCallback: (key) {
                      final i = _entryIndex[(key as ValueKey<String>).value];
                      return i == null || i >= split ? null : split - 1 - i;
                    },
                  ),
                ),
                const SliverToBoxAdapter(child: SizedBox(height: 6)),
              ],
              ),
            ),
            if (showJump)
              PositionedDirectional(
                start: 12,
                bottom: 10,
                child: _JumpButton(count: _unread.clamp(0, 99), up: _unreadAbove, onTap: _toNext),
              ),
          ]),
        ),
      ),
      if (d.talksThrough(widget.identityId) case final lead? when quote?.askId == null) ComposerSpace(child: TalkThrough(lead: lead))
      else ComposerSpace(child: Composer(
        identityId: widget.identityId,
        controller: controller,
        focus: focus,
        quote: quote,
        onClearQuote: quote == null ? null : () => setState(() => quote = null),
        onSent: () {
          if (scroll.hasClients) _toBottom();
        },
      )),
    ];

    // The phone: the title, the chips of what the conversation is about (a-he-chat), the conversation.
    Widget body() => Column(children: [
      header(),
      if (selectedItem == null && !searching) ConversationChips(key: ValueKey('chips-${widget.identityId}'), identityId: widget.identityId, tasks: convTasks),
      ...conversation(),
    ]);

    // A desktop: the title with its tabs over the chat (or its tasks, or its notes) and the panel beside it.
    Widget wideBody() => Column(children: [
      header(wide: true),
      Expanded(
        child: Row(children: [
          Expanded(
            child: switch (_tab) {
              1 => Container(color: p.chatBg, child: ConversationTaskList(tasks: convTasks, failed: ChatTaskFeed.failed.value, onOpen: (t) => openTask(context, t))),
              2 => Container(color: p.chatBg, child: ConversationNotes(identityId: widget.identityId)),
              _ => Column(children: conversation()),
            },
          ),
          SizedBox(width: ConversationTasksPanel.width, child: ConversationTasksPanel(key: ValueKey('panel-${widget.identityId}'), identityId: widget.identityId)),
        ]),
      ),
    ]);

    // Beside the conversation list (a-he-home-desktop): the chat and its tasks in a 280 column; `info` puts
    // the conversation's panel (320) there instead.
    Widget besideListBody() => Column(children: [
      header(besideList: true),
      Expanded(
        child: Row(children: [
          Expanded(child: Column(children: conversation())),
          if (_info)
            SizedBox(width: ConversationTasksPanel.width, child: ConversationTasksPanel(key: ValueKey('panel-${widget.identityId}'), identityId: widget.identityId))
          else
            SizedBox(width: ConversationTaskColumn.width, child: ConversationTaskColumn(key: ValueKey('column-${widget.identityId}'), tasks: convTasks, failed: ChatTaskFeed.failed.value)),
        ]),
      ),
    ]);

    // Only the shell has the list beside the chat; a chat on its own needs the room for the tabs and the full panel.
    final besideList = widget.embedded;
    Widget layout() => LayoutBuilder(builder: (context, c) {
      if (c.maxWidth < (besideList ? kChatPanelFrom : kChatTabsFrom) || (c.maxHeight < 560 && c.maxWidth < 1100) || MediaQuery.textScalerOf(context).scale(1) >= 1.5) return body();
      return besideList && c.maxWidth < kChatTabsFrom ? besideListBody() : wideBody();
    });
    if (widget.embedded) return layout();
    return Scaffold(backgroundColor: p.surface, body: SafeArea(child: layout()));
  }

  /// The task cards under messages (a-he-chat `.tref`): item id → the tasks opened in that turn.
  Map<String, List<TaskProgress>> _taskCards = const {};

  Map<String, List<TaskProgress>> _resolveCards(Conversation chat, List<TaskProgress>? tasks) {
    final refs = taskCardsByItem(chat.items);
    if (refs.isEmpty || tasks == null) return const {};
    final out = <String, List<TaskProgress>>{};
    final missing = <Object>{};
    for (final MapEntry(:key, :value) in refs.entries) {
      for (final r in value) {
        final t = resolveTaskRef(tasks, r);
        if (t == null) {
          missing.add(r);
        } else if (!(out[key] ??= []).any((x) => x.id == t.id)) {
          out[key]!.add(t);
        }
      }
    }
    // A task opened a moment ago is not in the list yet: read it again, once for each new one.
    if (missing.isNotEmpty && !missing.every(_askedFor.contains)) {
      _askedFor = {..._askedFor, ...missing};
      final backend = StoreScope.read(context).backend;
      WidgetsBinding.instance.addPostFrameCallback((_) => ChatTaskFeed.load(backend));
    }
    return out;
  }

  // Day separators, items, then the live line at the bottom. Cheap: no widgets, and recomputed only
  // when the list itself changes (not when a streaming bubble grows).
  List<_Entry> _entries(Conversation chat) {
    final items = chat.items;
    // The zone too: day separators follow org.yaml's `timezone` once hq sends it (#121).
    final firstNew = _firstNew(chat);
    final sig = (items.length, items.firstOrNull?.id, items.lastOrNull?.id, CompanyTime.stamp, firstNew);
    if (identical(items, _entryItems) && _entrySig == sig && _entryCache != null) return _entryCache!;
    final out = <_Entry>[];
    // Row keys of our own start with \u0000, so they can never equal an item id.
    if (items.isEmpty) out.add(const _Entry('\u0000empty'));
    DateTime? day;
    for (final it in items) {
      final dd = dayStart(it.ts);
      if (day != dd) {
        day = dd;
        // Unique even when items arrive out of order and a day shows up twice.
        out.add(_Entry('\u0000day:${dd.millisecondsSinceEpoch}:${it.id}', day: dd));
      }
      if (it.id == firstNew) out.add(const _Entry(_kNew));
      if (it is ShiftMarker || it is EventLine && !it.strong && !it.keep || it is InternalMsg && it.from == kSystemId) {
        final run = out.lastOrNull;
        if (run?.system != null) { run!.system!.add(it); continue; }
        out.add(_Entry('\u0000system:${it.id}', system: [it]));
        continue;
      }
      if (it is InternalMsg) {
        // A run of them folds into one line; a single one stays a line of its own.
        final run = out.isEmpty ? null : out.last;
        if (run != null && run.group != null) {
          run.group!.add(it);
          continue;
        }
        if (run != null && run.item is InternalMsg) {
          out.removeLast();
          out.add(_Entry('\u0000run:${run.item!.id}', group: [run.item as InternalMsg, it]));
          continue;
        }
      }
      out.add(_Entry(it.id, item: it));
    }
    _groupOf = {
      for (final e in out)
        if (e.group != null) for (final m in e.group!) m.id: e.key,
      for (final e in out)
        if (e.system != null) for (final m in e.system!) m.id: e.key,
    };
    out.add(const _Entry(_kLive));
    _entryItems = items;
    _entrySig = sig;
    _entryIndex = {for (final (i, e) in out.indexed) e.key: i};
    return _entryCache = out;
  }

  List<ChatItem>? _entryItems;
  Object? _entrySig;
  List<_Entry>? _entryCache;
  Map<String, int> _entryIndex = const {};

  /// The folded run each message between workers is in, and the runs that are open.
  Map<String, String> _groupOf = const {};
  final _openGroups = <String>{};
  String? _scrolledToHit;

  // The last widget built for each text row, with what it was built from. A row whose message did
  // not change returns the same widget object, and Flutter skips it: a streaming token rebuilds the
  // bubble that grew and nothing else on screen.
  final _rowCache = <String, (Object, Widget)>{};
  List<Object?> _rowDeps = const [];

  /// Anything the cached rows close over (theme, text size, the conversation and data objects):
  /// drop them all when one of these is replaced.
  void _checkRowDeps(List<Object?> deps) {
    if (deps.length == _rowDeps.length && Iterable<int>.generate(deps.length).every((i) => identical(deps[i], _rowDeps[i]))) return;
    _rowDeps = deps;
    _rowCache.clear();
  }

  Object? _rowSig(ChatItem it, String? hitId) => switch (it) {
        TextMsg() => (it.text, it.streaming, it.author, it.attachments.length, it.cacheMiss, selected == it.id, hitId == it.id, _flash == it.id, Object.hashAll([for (final t in _taskCards[it.id] ?? const <TaskProgress>[]) (t.id, t.title, t.stage)])),
        UserMsg() => (it.text, it.delivery, it.priority, it.waitingOn, it.forwarded, it.serverBusy, it.replyTo?.text, selected == it.id, hitId == it.id, _flash == it.id),
        _ => null,
      };

  Widget _row(BuildContext context, _Entry e, Conversation chat, CompanyData d, Set<String> superseded, String? hitId) {
    final p = context.p;
    final it0 = e.item;
    final sig = it0 == null ? null : _rowSig(it0, hitId);
    if (sig != null) {
      final hit = _rowCache[e.key];
      if (hit != null && hit.$1 == sig) return hit.$2;
      if (_rowCache.length > 400) _rowCache.clear();
      final w = _buildRow(context, e, chat, d, superseded, hitId, p);
      _rowCache[e.key] = (sig, w);
      return w;
    }
    return _buildRow(context, e, chat, d, superseded, hitId, p);
  }

  Widget _buildRow(BuildContext context, _Entry e, Conversation chat, CompanyData d, Set<String> superseded, String? hitId, Palette p) {
    if (e.key == '\u0000empty') {
      final who = d.who(widget.identityId);
      return ServiceLine(text: '${who.name} · ${who.title}');
    }
    if (e.key == _kLive) {
      final who = d.who(widget.identityId);
      return LiveIndicator(live: chat.live, name: who.name, gender: who.gender);
    }
    if (e.key == _kNew) return const _NewLine();
    if (e.day != null) return ServiceLine(text: _dayLabel(e.day!));
    if (e.system != null) {
      final l = AppLocalizations.of(context);
      final open = _openGroups.contains(e.key);
      return Column(mainAxisSize: MainAxisSize.min, children: [
        ServiceLine(text: l.systemUpdates(e.system!.length), icon: 'info', onTap: () => setState(() => open ? _openGroups.remove(e.key) : _openGroups.add(e.key)), tapHint: l.more),
        if (open) for (final m in e.system!)
          if (m is InternalMsg) _decorate(m, InternalMsgRow(msg: m, inGroup: true), hitId, p) else ServiceLine(text: m is EventLine ? cleanSystemText(m.text, l, machines: {for (final s in d.presence.values) if (s.machine != null) s.machine!}) : l.systemUpdates(1), icon: 'info'),
      ]);
    }
    if (e.group != null) {
      return InternalGroupRow(
        count: e.group!.length,
        open: _openGroups.contains(e.key),
        onToggle: () => setState(() => _openGroups.contains(e.key) ? _openGroups.remove(e.key) : _openGroups.add(e.key)),
        children: [for (final m in e.group!) _decorate(m, InternalMsgRow(msg: m, inGroup: true), hitId, p)],
      );
    }
    final it = e.item!;
    Widget w = _item(context, it, chat, d, superseded);
    // A card quotes the same way as a message: a long press or a swipe, never a tap (#258).
    if (it is UserMsg || it is TextMsg || it is AskCard) {
      w = _Selectable(
        selected: selected == it.id,
        onLongPress: () => setState(() => selected = it.id),
        onSwipe: () => _quoteItem(it, d),
        child: w,
      );
    }
    return _decorate(it, w, hitId, p);
  }

  /// What marks a row as the one sought: the key the list scrolls to, the moment it is lit, a search hit.
  Widget _decorate(ChatItem it, Widget w, String? hitId, Palette p) {
    // Cards light themselves (flash:); a message, or a line between workers, is lit here.
    if (_flash == it.id && it is! AskCard) w = Container(color: p.accentSoft, child: w);
    if (it.id == hitId) {
      final k = GlobalKey();
      w = Container(key: k, color: p.accentSoft, child: w);
      // Scroll to a match once, when it becomes the match; not again on every rebuild (a
      // streaming reply while searching used to yank the list back to the match each token).
      if (_scrolledToHit != hitId) {
        _scrolledToHit = hitId;
        WidgetsBinding.instance.addPostFrameCallback((_) {
          final c = k.currentContext;
          if (c != null) Scrollable.ensureVisible(c, alignment: 0.3);
        });
      }
    }
    return w;
  }

  Widget _item(BuildContext context, ChatItem it, Conversation chat, CompanyData d, Set<String> superseded) {
    final store = StoreScope.read(context);
    return switch (it) {
      UserMsg() => UserBubble(
          msg: it,
          identityId: widget.identityId,
          onRetract: () async {
            final t = await store.retract(widget.identityId, it);
            if (t != null) {
              controller.text = t;
              focus.requestFocus();
            }
          },
          onStopNow: () => _stop(chat, d.who(widget.identityId)),
          onRetry: () => store.resend(widget.identityId, it),
          onBusy: (toLead) => store.chooseBusy(widget.identityId, it, toLead: toLead),
        ),
      TextMsg() => TextBubble(msg: it, from: widget.identityId, footer: [for (final t in _taskCards[it.id] ?? const <TaskProgress>[]) TaskRefCard(task: t)]),
      ToolGroup() when _taskCards[it.id] != null => Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          ToolGroupRow(group: it, identityId: widget.identityId),
          Bubble(out: false, child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [for (final t in _taskCards[it.id]!) TaskRefCard(task: t)])),
        ]),
      ToolGroup() => ToolGroupRow(group: it, identityId: widget.identityId),
      DiffCard() => DiffCardView(card: it),
      TestResultCard() => TestCardView(card: it),
      TerminalCard() => TerminalCardView(card: it),
      PrCard() => PrCardView(card: it),
      AskCard() => AskCardView(
          card: it,
          superseded: superseded.contains(it.id),
          flash: _flash == it.id,
          onOther: () {
            setState(() => quote = Quote(author: d.who(it.from).name, text: (it.headline ?? it.question).split('\n').first, itemId: it.id, askId: it.askId, go: it is GoCard));
            focus.requestFocus();
          },
        ),
      DecidedCard() => DecidedCardView(card: it),
      PermissionCard() => PermissionCardView(card: it),
      FileMsg() => FileBubble(msg: it),
      ShiftMarker() => ServiceLine(
          icon: 'autorenew',
          text: AppLocalizations.of(context).systemUpdates(1),
        ),
      EventLine() => ServiceLine(text: it.text, icon: it.icon, strong: it.strong),
      InternalMsg() => InternalMsgRow(msg: it),
      HandoffCard() => HandoffCardView(card: it, from: widget.identityId),
      // A turn that ended in an error: hq caught it itself (turn.error, error-watch.ts).
      ErrorLine() => ServiceLine(text: ErrorReports.instance.active ? '${it.text} ${SentNote.text}.' : it.text, icon: 'error', iconColor: context.p.urgent),
      UnknownItem() => ServiceLine(text: UiCopy.copy.event(it.kind)),
    };
  }

  static String _dayLabel(DateTime d) {
    final ago = daysAgo(d, CompanyTime.now());
    if (ago == 0) return UiCopy.copy.today2;
    if (ago == 1) return UiCopy.copy.yesterday2;
    final days = [UiCopy.copy.mon, UiCopy.copy.tue, UiCopy.copy.wed, UiCopy.copy.thu, UiCopy.copy.fri, UiCopy.copy.sat, UiCopy.copy.sun];
    return '${days[wall(d).weekday - 1]} ${dm(d)}';
  }
}

// ───────────────────────────── bars ─────────────────────────────

class _ChatBar extends StatelessWidget {
  const _ChatBar({
    required this.who,
    required this.presence,
    required this.chat,
    required this.team,
    required this.embedded,
    required this.onStop,
    required this.onSearch,
    required this.onMenu,
    this.wide = false,
    this.tab = 0,
    this.openTasks,
    this.onTab,
    this.onInfo,
    this.infoOpen = false,
  });
  final Identity who;
  final Presence presence;
  final Conversation chat;
  final Team? team;
  final bool embedded;
  final VoidCallback onStop;
  final VoidCallback onSearch;
  final void Function(String) onMenu;

  /// A desktop: the tabs in the title and the panel beside (a-he-chat-desktop).
  final bool wide;
  final int tab;

  /// The conversation's open tasks, for the tab; null while they load.
  final int? openTasks;
  final void Function(int)? onTab;

  /// Beside the list (a-he-home-desktop): `info` swaps the task column for the conversation's panel, and the
  /// title has the search and the menu the phone keeps in the worker sheet. Null on a phone.
  final VoidCallback? onInfo;
  final bool infoOpen;

  /// What the mockup has no room for in the title: the files, mute and stop.
  Widget _menu(BuildContext context, CompanyData d, AppLocalizations l) => PopupMenuButton<String>(tooltip: l.more, onSelected: onMenu, icon: Ic('more_horiz', color: context.p.text2), itemBuilder: (_) => [
    PopupMenuItem(value: 'files', child: Text(l.mediaFiles)),
    PopupMenuItem(value: 'stop', child: Text(l.stop)),
    PopupMenuItem(value: 'mute', child: Text(d.conversation(who.id)?.muted == true ? l.unmute : l.mute)),
  ]);

  @override
  Widget build(BuildContext context) {
    UiCopy.watch(context);
    final p = context.p;
    final store = StoreScope.of(context);
    final d = store.data!;
    final busy = chat.live.busy;
    final stopped = chat.live.phase == LivePhase.stopped;
    final f = who.gender == Gender.f;
    final linkDown = store.status.state == LinkState.offline;

    // The live status line is always true (chat.md §1): offline says so instead of "working".
    Widget status;
    if (linkDown) {
      status = StatusWord(icon: 'cloud_off', word: UiCopy.copy.offlineLastKnown(statusWord(presence.status, who.gender)), size: 12);
    } else if (stopped) {
      status = StatusWord(icon: 'stop_circle', word: '${f ? UiCopy.copy.stopped : UiCopy.copy.stopped2} · ${chat.live.stoppedAt}', size: 12);
    } else if (busy) {
      status = StatusWord(
        icon: statusIcon(WorkerStatus.working),
        word: '${statusWord(WorkerStatus.working, who.gender)}${presence.activity != null ? ' · ${presence.activity}' : ''} · ',
        size: 12,
        trailing: Semantics(button: true, label: UiCopy.copy.stop2, child: GestureDetector(onTap: onStop, child: Text(UiCopy.copy.stop2, style: TextStyle(fontFamily: kFont, fontSize: 12, height: 1.4, fontWeight: FontWeight.w700, color: p.accent)))),
      );
    } else {
      status = StatusWord.of(presence, who.gender, size: 12);
    }

    {
      final l = AppLocalizations.of(context);
      // The status line only when it says something he acts on (working, with "עצירה"; stopped; offline). The
      // mockup has none: a deviation, so that stopping a worker never hides behind a menu.
      final showStatus = linkDown || stopped || busy;
      final title = Column(crossAxisAlignment: CrossAxisAlignment.start, mainAxisSize: MainAxisSize.min, children: [
        Row(mainAxisSize: MainAxisSize.min, children: [
          Flexible(child: ProductContentText(who.name, maxLines: 1, overflow: TextOverflow.ellipsis, style: T.name.copyWith(color: p.text, fontSize: 16))),
          const SizedBox(width: 8),
          const LinkHint(),
        ]),
        ProductContentText(d.roleLine(who.id), maxLines: 1, overflow: TextOverflow.ellipsis, style: T.meta.copyWith(color: p.text2)),
        if (showStatus) status,
      ]);
      if (wide) {
        Widget tabChip(int i, String text) => Padding(
          padding: const EdgeInsetsDirectional.only(end: 8),
          child: Material(
            color: tab == i ? p.accentSoft : p.surface,
            shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(8), side: BorderSide(color: tab == i ? Colors.transparent : p.line)),
            child: InkWell(
              key: ValueKey('chat-tab-$i'),
              borderRadius: BorderRadius.circular(8),
              onTap: () => onTab?.call(i),
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
                child: Semantics(selected: tab == i, button: true, child: Text(text, style: T.small.copyWith(color: p.text, fontWeight: tab == i ? FontWeight.w600 : FontWeight.w400))),
              ),
            ),
          ),
        );
        return Container(
          decoration: BoxDecoration(color: p.surface, border: Border(bottom: BorderSide(color: p.line))),
          padding: const EdgeInsetsDirectional.fromSTEB(20, 10, 12, 10),
          child: Row(children: [
            ProjectMonogram.person(d, who.id, size: 36),
            const SizedBox(width: 10),
            Flexible(child: InkWell(onTap: () => _workerSheet(context, d), child: title)),
            const SizedBox(width: 20),
            tabChip(0, l.chatTab),
            tabChip(1, openTasks == null ? l.tasks : l.chatTasksTab(openTasks!)),
            ChatNotesBuilder(
              key: ValueKey('pages-${who.id}'),
              identityId: who.id,
              builder: (context, rows, _) => tabChip(2, rows == null ? l.chatPagesTab : l.chatPagesTabCount(rows.length)),
            ),
            const Spacer(),
            IBtn('search', tip: l.searchChat, onTap: onSearch),
            _menu(context, d, l),
          ]),
        );
      }
      return Container(
        decoration: BoxDecoration(color: p.surface),
        padding: EdgeInsetsDirectional.fromSTEB(embedded ? 16 : 4, 6, 8, 6),
        child: Row(children: [
          if (!embedded) IBtn(backIcon(context), tip: l.back, onTap: () => Navigator.maybePop(context)),
          ProjectMonogram.person(d, who.id, size: 36),
          const SizedBox(width: 10),
          Expanded(child: InkWell(onTap: onInfo ?? () => _workerSheet(context, d), child: title)),
          PagesButton(key: ValueKey('pages-${who.id}'), identityId: who.id),
          if (onInfo != null) ...[
            IBtn('search', tip: l.searchChat, onTap: onSearch),
            _menu(context, d, l),
            IBtn('info', key: const Key('chat-info'), tip: l.role, fill: infoOpen, onTap: onInfo),
          ] else
            IBtn('info', tip: l.role, onTap: () => _workerSheet(context, d)),
        ]),
      );
    }
  }

  void _workerSheet(BuildContext context, CompanyData d) {
    final p = context.p;
    final pr = presence;
    final rows = <(String, String)>[
      (UiCopy.copy.team2, team?.name ?? '—'),
      (UiCopy.copy.reports, team?.leadId != null && team!.leadId != who.id ? d.who(team!.leadId!).name : companyNames.manager),
    ];
    showModalBottomSheet(
      context: context,
      backgroundColor: p.bg,
      showDragHandle: true,
      isScrollControlled: true,
      builder: (_) => SafeArea(
        child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Padding(
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 12),
            child: Row(children: [
              Monogram.of(d, who.id),
              const SizedBox(width: 12),
              Expanded(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text('${who.name} · ${who.title}', style: T.name.copyWith(color: p.text)),
                  StatusWord.of(pr, who.gender, withActivity: true),
                ]),
              ),
            ]),
          ),
          ListBlock(inset: 16, children: [
            for (final (k, v) in rows)
              Padding(
                padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 11),
                child: Row(children: [
                  Text(k, style: T.row2.copyWith(color: p.text2)),
                  const Spacer(),
                  Rich(v, style: T.row2.copyWith(color: p.text)),
                ]),
              ),
          ]),
          // The phone's title has only "i" (a-he-chat): what was in its icons is here.
          if (!wide) Builder(builder: (sheet) {
            final l = AppLocalizations.of(sheet);
            Widget action(String icon, String text, VoidCallback onTap) => ListTile(
              leading: Ic(icon, color: p.text2),
              title: Text(text, style: T.row2.copyWith(color: p.text)),
              onTap: () {
                Navigator.pop(sheet);
                onTap();
              },
            );
            return Padding(
              padding: const EdgeInsets.only(top: 8),
              child: Column(mainAxisSize: MainAxisSize.min, children: [
                action('search', l.searchChat, onSearch),
                action('folder', l.mediaFiles, () => onMenu('files')),
                action(d.conversation(who.id)?.muted == true ? 'notifications' : 'notifications_off', d.conversation(who.id)?.muted == true ? l.unmute : l.mute, () => onMenu('mute')),
                if (chat.live.busy) action('stop_circle', l.stop, onStop),
              ]),
            );
          }),
        ]),
      ),
    );
  }
}

/// From this width the conversation has its task column beside it (a-he-home-desktop, 280), and from the
/// second one its tabs and full panel (a-he-chat-desktop, 320).
const kChatPanelFrom = 560.0, kChatTabsFrom = 1000.0;

/// The ids of GO cards with a newer one open from the same worker: only the newest asks him (#258).
Set<String> supersededGos(List<ChatItem> items) {
  final open = items.whereType<GoCard>().where((g) => g.state == AskState.open).toList();
  final newest = <String, GoCard>{};
  for (final g in open) {
    if (!(newest[g.from]?.ts.isAfter(g.ts) ?? false)) newest[g.from] = g;
  }
  return {for (final g in open) if (!identical(newest[g.from], g)) g.id};
}

/// The worker finished: when, what it did, and its task.
class _FinishedBar extends StatelessWidget {
  const _FinishedBar({required this.who, required this.work});
  final Identity who;
  final FinishedWork work;
  @override
  Widget build(BuildContext context) {
    UiCopy.watch(context);
    final p = context.p;
    final summary = work.summary?.trim();
    return Semantics(
      button: true,
      child: Material(
        color: p.surface,
        child: InkWell(
          key: const Key('chat-finished'),
          onTap: () => Navigator.of(context).push(MaterialPageRoute<void>(builder: (_) => ProductTaskScreen(id: work.task))),
          child: Container(
            constraints: const BoxConstraints(minHeight: 48),
            decoration: BoxDecoration(border: Border(bottom: BorderSide(color: p.line))),
            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
            child: Row(children: [
              Ic(statusIcon(WorkerStatus.done), size: 18, fill: true, color: p.text),
              const SizedBox(width: 8),
              Expanded(
                child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text('${statusWord(WorkerStatus.done, who.gender)} · ${whenV2(work.at, CompanyTime.now())}',
                      style: TextStyle(fontFamily: kFont, fontSize: 13.5, height: 1.4, fontWeight: FontWeight.w700, color: p.text)),
                  ProductContentText(summary == null || summary.isEmpty ? work.title : summary,
                      maxLines: 2, overflow: TextOverflow.ellipsis, style: TextStyle(fontFamily: kFont, fontSize: 13.5, height: 1.4, color: p.text2)),
                ]),
              ),
              const SizedBox(width: 8),
              Text(UiCopy.copy.toTheTask, style: TextStyle(fontFamily: kFont, fontSize: 13.5, fontWeight: FontWeight.w700, color: p.accent)),
            ]),
          ),
        ),
      ),
    );
  }
}

/// "מחכה לך" strip: what is open for him here can never scroll away unseen. A tap anywhere on it brings the
/// card into view and lights it; with more than one, the first. With nothing open, there is no strip (#258).
class _PinBar extends StatelessWidget {
  const _PinBar({required this.open, required this.onTap});
  final List<AskCard> open;
  final VoidCallback onTap;
  @override
  Widget build(BuildContext context) {
    UiCopy.watch(context);
    final p = context.p;
    final ask = open.first;
    final many = open.length > 1;
    final (what, link) = many
        ? (UiCopy.copy.openDecisions(open.length), UiCopy.copy.firstTime)
        : ask is GoCard
            ? (AppLocalizations.of(context).approve, UiCopy.copy.request2)
            : (ask.blocking ? UiCopy.copy.blockingQuestion : UiCopy.copy.question, UiCopy.copy.question2);
    return Semantics(
      button: true,
      label: many ? what : UiCopy.copy.since2(what, hm(ask.ts)),
      hint: link,
      excludeSemantics: true,
      child: Material(
        color: p.surface,
        child: InkWell(
          onTap: onTap,
          child: Container(
            constraints: const BoxConstraints(minHeight: 48),
            decoration: BoxDecoration(border: Border(bottom: BorderSide(color: p.line))),
            padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 6),
            child: Row(children: [
              Ic('front_hand', size: 18, fill: true, color: p.text),
              const SizedBox(width: 8),
              Expanded(
                child: Text.rich(
                  TextSpan(children: [
                    TextSpan(text: what, style: const TextStyle(fontWeight: FontWeight.w700)),
                    if (!many) TextSpan(text: ' · ${hm(ask.ts)}'),
                  ]),
                  style: TextStyle(fontFamily: kFont, fontSize: 13.5, height: 1.4, color: p.text),
                ),
              ),
              Text(link, style: TextStyle(fontFamily: kFont, fontSize: 13.5, fontWeight: FontWeight.w700, color: p.accent)),
            ]),
          ),
        ),
      ),
    );
  }
}

class _SelectionBar extends StatelessWidget {
  const _SelectionBar({required this.onClose, required this.onQuote, required this.onCopy, required this.onWhy, this.onSelectText});
  final VoidCallback onClose, onQuote, onCopy, onWhy;
  final VoidCallback? onSelectText;
  @override
  Widget build(BuildContext context) {
    UiCopy.watch(context);
    final p = context.p;
    return Container(
      height: 57,
      decoration: BoxDecoration(color: p.surface, border: Border(bottom: BorderSide(color: p.line))),
      padding: const EdgeInsets.symmetric(horizontal: 4),
      child: Row(children: [
        IBtn('close', tip: UiCopy.copy.close2, onTap: onClose),
        const Spacer(),
        IBtn('reply', tip: UiCopy.copy.quote, onTap: onQuote),
        IBtn('content_copy', tip: UiCopy.copy.copy, onTap: onCopy),
        if (onSelectText != null) IBtn('select_all', tip: UiCopy.copy.selectText, onTap: onSelectText!),
        IBtn('help', tip: UiCopy.copy.why, onTap: onWhy),
        IBtn('share', tip: UiCopy.copy.share, onTap: onCopy),
      ]),
    );
  }
}

class _SearchBar extends StatelessWidget {
  const _SearchBar({required this.count, required this.index, required this.onChanged, required this.onUp, required this.onDown, required this.onClose});
  final int count;
  final int index;
  final ValueChanged<String> onChanged;
  final VoidCallback onUp, onDown, onClose;
  @override
  Widget build(BuildContext context) {
    UiCopy.watch(context);
    final p = context.p;
    return Container(
      height: 57,
      decoration: BoxDecoration(color: p.surface, border: Border(bottom: BorderSide(color: p.line))),
      padding: const EdgeInsets.symmetric(horizontal: 4),
      child: Row(children: [
        IBtn('close', tip: UiCopy.copy.closeSearch, onTap: onClose),
        Expanded(
          child: TextField(
            autofocus: true,
            onChanged: onChanged,
            style: T.body.copyWith(color: p.text),
            decoration: InputDecoration(border: InputBorder.none, hintText: UiCopy.copy.searchThisChat, hintStyle: T.body.copyWith(color: p.text3)),
          ),
        ),
        if (count > 0) Text(UiCopy.copy.of2(index + 1, count), style: T.meta.copyWith(color: p.text2)),
        IBtn('keyboard_arrow_down', tip: UiCopy.copy.previous, onTap: onUp),
        Transform.flip(flipY: true, child: IBtn('keyboard_arrow_down', tip: UiCopy.copy.next, onTap: onDown)),
      ]),
    );
  }
}

/// Before the first message he had not read when he came.
class _NewLine extends StatelessWidget {
  const _NewLine();
  @override
  Widget build(BuildContext context) {
    final p = context.p;
    final line = Expanded(child: Divider(height: 1, color: p.line));
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 6),
      child: Row(children: [
        line,
        Padding(padding: const EdgeInsets.symmetric(horizontal: 10), child: Text(AppLocalizations.of(context).chatNew, style: T.small.copyWith(color: p.text2))),
        line,
      ]),
    );
  }
}

class _JumpButton extends StatelessWidget {
  const _JumpButton({required this.count, required this.up, required this.onTap});
  final int count;
  final bool up;
  final VoidCallback onTap;
  @override
  Widget build(BuildContext context) {
    UiCopy.watch(context);
    final p = context.p;
    return Tooltip(
      message: up ? AppLocalizations.of(context).chatToUnread : UiCopy.copy.jumpLatest,
      child: GestureDetector(
        onTap: onTap,
        child: Stack(clipBehavior: Clip.none, children: [
          Container(
            width: 40,
            height: 40,
            decoration: BoxDecoration(color: p.surface, shape: BoxShape.circle, boxShadow: const [BoxShadow(color: Color(0x2E000000), blurRadius: 4, offset: Offset(0, 1))]),
            child: Center(child: RotatedBox(quarterTurns: up ? 2 : 0, child: Ic('keyboard_arrow_down', color: p.text2))),
          ),
          if (count > 0)
            PositionedDirectional(
              top: -6,
              end: -4,
              child: Container(
                constraints: const BoxConstraints(minWidth: 18),
                height: 18,
                padding: const EdgeInsets.symmetric(horizontal: 4),
                decoration: BoxDecoration(color: p.text, borderRadius: BorderRadius.circular(9)),
                alignment: Alignment.center,
                child: Text('$count', style: TextStyle(fontFamily: kFont, fontSize: 11, fontWeight: FontWeight.w700, color: p.surface)),
              ),
            ),
        ]),
      ),
    );
  }
}

/// Long press selects (WhatsApp), swipe toward the middle quotes (chat.md §4).
class _Selectable extends StatefulWidget {
  const _Selectable({required this.child, required this.selected, required this.onLongPress, required this.onSwipe});
  final Widget child;
  final bool selected;
  final VoidCallback onLongPress;
  final VoidCallback onSwipe;
  @override
  State<_Selectable> createState() => _SelectableState();
}

class _SelectableState extends State<_Selectable> {
  double dx = 0;
  @override
  Widget build(BuildContext context) {
    UiCopy.watch(context);
    final p = context.p;
    return GestureDetector(
      onLongPress: widget.onLongPress,
      onHorizontalDragUpdate: (e) => setState(() => dx = (dx + e.delta.dx).clamp(-72, 72)),
      onHorizontalDragEnd: (_) {
        if (dx.abs() > 48) widget.onSwipe();
        setState(() => dx = 0);
      },
      child: Container(
        color: widget.selected ? p.accentSoft.withValues(alpha: 0.6) : null,
        child: Transform.translate(offset: Offset(dx, 0), child: widget.child),
      ),
    );
  }
}

const _kLive = '\u0000live';
const _kNew = '\u0000new';

/// The anchor key when every row is below the anchor.
const _kTop = '\u0000top';
const _kCenter = ValueKey('\u0000center');

/// What is his to decide in this conversation, oldest first (#258): the questions and the newest GO that hq
/// still has open for him. hq is the source: a card the history shows as open, but that was closed, replaced
/// or handed back to the manager, is not counted, and a task to check is not a decision. Writing in the
/// composer is a message, never an answer by itself: answering is a button, or a quote he chose.
List<AskCard> chatDecisions(CompanyData d, Conversation chat, {required Set<String> superseded, required bool Function(AskCard) pending}) {
  final his = {
    for (final w in d.waiting)
      if (w.askId != null && w.from == chat.identityId && (w.kind == WaitKind.go || w.kind == WaitKind.blockingAsk || w.kind == WaitKind.softAsk) && (w.state == WaitState.open || w.state == WaitState.pending))
        w.askId!,
  };
  return [
    for (final a in chat.items.whereType<AskCard>())
      if (a is! CheckCard && a.state == AskState.open && his.contains(a.askId) && !superseded.contains(a.id) && !pending(a)) a,
  ];
}

/// One row of the chat list: a day separator, an item, the empty-chat header or the live line.
class _Entry {
  const _Entry(this.key, {this.item, this.day, this.group, this.system});
  final List<ChatItem>? system;
  final String key;

  /// A run of messages between workers, folded into one line.
  final List<InternalMsg>? group;
  final ChatItem? item;
  final DateTime? day;
}

/// System transport details are not product copy. Task and message IDs stay in each tool's details,
/// and so do the names of the machines shifts run on ([machines], from the workers' presence).
String cleanSystemText(String text, AppLocalizations l, {Set<String> machines = const {}}) {
  final names = [for (final m in machines) if (m.isNotEmpty) RegExp.escape(m)];
  final cleaned = text.replaceAll(RegExp('\\b(?:[a-z][a-z0-9-]*-t\\d+(?:-[a-z0-9:.-]+)?|t\\d+|msg_id|hq|lease-\\d+${names.map((n) => '|$n').join()})\\b', caseSensitive: false), '').replaceAll('``', '').replaceAll(RegExp(r'\s+'), ' ').trim();
  return cleaned.isEmpty ? l.systemUpdates(1) : cleaned;
}
