// Cards, rows and the other places content sits on.
import 'package:flutter/material.dart';

import '../../l10n/app_localizations.dart';
import '../common.dart';
import '../keep_place.dart';
import 'controls.dart';
import 'kit_theme.dart';
import 'state.dart';

/// Anything tapped: at least 48 high, a button to a screen reader, an outline when the keyboard is on it.
class KitTap extends StatefulWidget {
  const KitTap({super.key, required this.child, this.onTap, this.radius = 12, this.minHeight = kKitTouch, this.selected, this.toggled, this.label, this.button = false});
  final Widget child;
  final VoidCallback? onTap;
  final double radius, minHeight;
  final bool? selected, toggled;
  final String? label;

  /// Still a button to a screen reader when it cannot be pressed.
  final bool button;

  @override
  State<KitTap> createState() => _KitTapState();
}

class _KitTapState extends State<KitTap> {
  bool _focus = false;

  @override
  Widget build(BuildContext context) {
    final box = ConstrainedBox(constraints: BoxConstraints(minHeight: widget.minHeight, minWidth: kKitTouch), child: widget.child);
    if (widget.onTap == null && widget.selected == null && widget.toggled == null && !widget.button) return box;
    return MergeSemantics(
      child: Semantics(
        button: widget.toggled == null,
        enabled: widget.onTap != null,
        selected: widget.selected,
        toggled: widget.toggled,
        label: widget.label,
        child: Material(
          type: MaterialType.transparency,
          child: InkWell(
            onTap: widget.onTap,
            onFocusChange: (on) => setState(() => _focus = on && FocusManager.instance.highlightMode == FocusHighlightMode.traditional),
            borderRadius: BorderRadius.circular(widget.radius),
            child: DecoratedBox(
              position: DecorationPosition.foreground,
              decoration: BoxDecoration(
                borderRadius: BorderRadius.circular(widget.radius),
                border: _focus ? Border.all(color: Kit.of(context).text, width: 3) : null,
              ),
              child: box,
            ),
          ),
        ),
      ),
    );
  }
}

class KitCard extends StatelessWidget {
  const KitCard({super.key, required this.child, this.padding = const EdgeInsets.all(16)});
  final Widget child;
  final EdgeInsetsGeometry padding;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context);
    return Container(
      width: double.infinity,
      padding: padding,
      decoration: BoxDecoration(color: k.surface, borderRadius: BorderRadius.circular(kKitCardRadius), boxShadow: k.shadow),
      child: child,
    );
  }
}

/// Rows in one card with a hairline between them. Empty: the sentence that says so.
class KitList extends StatelessWidget {
  const KitList({super.key, required this.children, this.empty});
  final List<Widget> children;
  final String? empty;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context);
    return KitCard(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 2),
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        if (children.isEmpty)
          Padding(padding: const EdgeInsets.symmetric(vertical: 12), child: Text(empty ?? AppLocalizations.of(context).kitNothingHere, style: Kt.body.copyWith(color: k.muted))),
        for (final (i, c) in children.indexed) ...[if (i > 0) Divider(height: 1, thickness: 1, color: k.line), c],
      ]),
    );
  }
}

class KitSection extends StatelessWidget {
  const KitSection({super.key, required this.title, required this.child, this.count, this.onOpen});
  final String title;
  final int? count;
  final VoidCallback? onOpen;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context);
    final head = Row(mainAxisSize: MainAxisSize.min, children: [
      Flexible(
        child: Text.rich(TextSpan(children: [
          TextSpan(text: title),
          if (count != null) TextSpan(text: '  $count', style: TextStyle(fontWeight: FontWeight.w400, color: k.muted)),
        ]), style: Kt.h2.copyWith(color: k.text)),
      ),
      if (onOpen != null) ...[const SizedBox(width: 6), Ic(chevronIcon(context), size: 22, color: k.muted)],
    ]);
    return Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Semantics(header: true, child: onOpen == null ? Padding(padding: const EdgeInsets.only(bottom: 8), child: head) : KitTap(onTap: onOpen, child: Align(widthFactor: 1, heightFactor: 1, alignment: AlignmentDirectional.centerStart, child: head))),
      child,
    ]);
  }
}

/// The square sign of a project or a place.
class KitMark extends StatelessWidget {
  const KitMark(this.icon, {super.key, this.size = 38});
  final String icon;
  final double size;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context);
    return Container(
      width: size,
      height: size,
      alignment: Alignment.center,
      decoration: BoxDecoration(color: k.tonal, borderRadius: BorderRadius.circular(12)),
      child: Ic(icon, size: size > 40 ? size / 2 : 22, color: k.text),
    );
  }
}

/// One line of a list: its sign, a title, what is known about it, and the way in.
class KitRow extends StatelessWidget {
  const KitRow({super.key, required this.title, this.leading, this.sub, this.subSpans, this.why, this.trailing, this.onTap, this.chevron = true, this.selected});
  final String title;
  final Widget? leading, trailing;
  final String? sub;

  /// [sub] when a part of it has its own weight or colour.
  final List<InlineSpan>? subSpans;

  /// A second line that explains: why it is stuck, what it waits for.
  final String? why;
  final VoidCallback? onTap;
  final bool chevron;
  final bool? selected;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context);
    final quiet = Kt.sub.copyWith(color: k.muted);
    return KeepMark(title, child: KitTap(
      onTap: onTap,
      minHeight: 56,
      selected: selected,
      child: Padding(
        padding: const EdgeInsets.symmetric(vertical: 11),
        child: Row(crossAxisAlignment: why == null ? CrossAxisAlignment.center : CrossAxisAlignment.start, children: [
          if (leading != null) ...[leading!, const SizedBox(width: 12)],
          Expanded(
            child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(isolateLtr(title), style: Kt.strong.copyWith(color: k.text)),
              if (subSpans != null) Text.rich(TextSpan(children: subSpans), style: quiet) else if (sub != null && sub!.isNotEmpty) Text(isolateLtr(sub!), style: quiet),
              if (why != null) Text(isolateLtr(why!), style: quiet),
            ]),
          ),
          if (trailing != null) ...[const SizedBox(width: 12), trailing!],
          if (onTap != null && chevron) ...[const SizedBox(width: 4), Ic(chevronIcon(context), size: 22, color: k.muted)],
        ]),
      ),
    ));
  }
}

/// A row that opens in place.
class KitFold extends StatefulWidget {
  const KitFold({super.key, required this.title, required this.children, this.leading, this.sub, this.open = false});
  final String title;
  final String? sub;
  final Widget? leading;
  final List<Widget> children;
  final bool open;

  @override
  State<KitFold> createState() => _KitFoldState();
}

class _KitFoldState extends State<KitFold> {
  late bool open = widget.open;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context);
    return Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
      Semantics(
        expanded: open,
        child: KitRow(
          title: widget.title,
          sub: widget.sub,
          leading: widget.leading,
          chevron: false,
          trailing: Ic(open ? 'expand_less' : 'expand_more', size: 22, color: k.muted),
          onTap: () => setState(() => open = !open),
        ),
      ),
      if (open)
        Padding(
          padding: const EdgeInsetsDirectional.only(start: 12, bottom: 8),
          child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            for (final (i, c) in widget.children.indexed) ...[if (i > 0) Divider(height: 1, thickness: 1, color: k.line), c],
          ]),
        ),
    ]);
  }
}

/// A fact and its value.
class KitFact extends StatelessWidget {
  const KitFact(this.name, this.value, {super.key});
  final String name, value;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context);
    return MergeSemantics(
      child: ConstrainedBox(
        constraints: const BoxConstraints(minHeight: kKitTouch),
        child: Padding(
          padding: const EdgeInsets.symmetric(vertical: 6),
          child: Row(mainAxisAlignment: MainAxisAlignment.spaceBetween, children: [
            Flexible(child: Text(name, style: Kt.body.copyWith(color: k.text))),
            const SizedBox(width: 12),
            Flexible(child: Text(isolateLtr(value), textAlign: TextAlign.end, style: Kt.body.copyWith(color: k.muted))),
          ]),
        ),
      ),
    );
  }
}

/// How much of something is used, [value] from 0 to 1.
class KitMeter extends StatelessWidget {
  const KitMeter({super.key, required this.name, required this.valueText, required this.value});
  final String name, valueText;
  final double value;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context);
    return MergeSemantics(
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        Row(mainAxisAlignment: MainAxisAlignment.spaceBetween, children: [
          Flexible(child: Text(name, style: Kt.body.copyWith(color: k.text))),
          const SizedBox(width: 12),
          Flexible(child: Text(isolateLtr(valueText), textAlign: TextAlign.end, style: Kt.body.copyWith(color: k.muted))),
        ]),
        const SizedBox(height: 6),
        ExcludeSemantics(
          child: ClipRRect(
            borderRadius: BorderRadius.circular(4),
            child: LinearProgressIndicator(value: value.clamp(0, 1).toDouble(), minHeight: 8, color: k.text, backgroundColor: k.tonal, stopIndicatorColor: Colors.transparent),
          ),
        ),
      ]),
    );
  }
}

/// What waits for him: the subject, the question, and the answers. The first card on a screen has the yellow button.
class KitNeedsYou extends StatelessWidget {
  const KitNeedsYou({super.key, required this.title, required this.actions, this.sub, this.question, this.body, this.bodyLines, this.onOpen});
  final String title;
  final String? sub, question, body;

  /// At most this many lines of [body]; the rest is on the page [onOpen] leads to.
  final int? bodyLines;
  final List<Widget> actions;
  final VoidCallback? onOpen;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context);
    return KeepMark('$title ${question ?? ''}', child: KitCard(
      child: Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        KitTap(
          onTap: onOpen,
          child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
            Row(children: [
              Expanded(
                child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
                  Text(isolateLtr(title), style: Kt.h2.copyWith(color: k.text)),
                  if (sub != null) Text(sub!, style: Kt.sub.copyWith(color: k.muted)),
                ]),
              ),
              if (onOpen != null) Ic(chevronIcon(context), size: 22, color: k.muted),
            ]),
            if (question != null) Padding(padding: const EdgeInsets.only(top: 8), child: Text(isolateLtr(question!), style: Kt.h2.copyWith(color: k.text))),
            if (body != null) Padding(padding: EdgeInsets.only(top: question == null ? 8 : 2), child: Text(isolateLtr(body!), maxLines: bodyLines, overflow: bodyLines == null ? null : TextOverflow.ellipsis, style: Kt.body.copyWith(color: question == null ? k.text : k.muted))),
          ]),
        ),
        KitActions(actions, answers: true),
      ]),
    ));
  }
}

/// Nothing to do here, or something went wrong: said in words, with what to do next if there is anything.
class KitNotice extends StatelessWidget {
  const KitNotice({super.key, required this.title, this.body, this.state = KitState.done, this.action});
  final String title;
  final String? body;
  final KitState state;
  final Widget? action;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context);
    return KitCard(
      child: Semantics(
        liveRegion: state == KitState.stuck,
        child: Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
          KitDisc(state: state),
          const SizedBox(width: 12),
          Expanded(
            child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(isolateLtr(title), style: Kt.strong.copyWith(color: k.text)),
              if (body != null) Text(isolateLtr(body!), style: Kt.sub.copyWith(color: k.muted)),
              if (action != null) KitActions([action!]),
            ]),
          ),
        ]),
      ),
    );
  }
}

/// The shape of a list while it loads.
class KitSkeleton extends StatelessWidget {
  const KitSkeleton({super.key, this.rows = 3});
  final int rows;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context);
    Widget bar(double width, double height) => FractionallySizedBox(
      widthFactor: width,
      child: Container(height: height, decoration: BoxDecoration(color: k.tonal, borderRadius: BorderRadius.circular(8))),
    );
    return Semantics(
      label: AppLocalizations.of(context).kitLoading,
      child: KitList(children: [
        for (var i = 0; i < rows; i++)
          Padding(
            padding: const EdgeInsets.symmetric(vertical: 14),
            child: Row(children: [
              Container(width: 30, height: 30, decoration: BoxDecoration(color: k.tonal, shape: BoxShape.circle)),
              const SizedBox(width: 12),
              Expanded(child: Column(crossAxisAlignment: CrossAxisAlignment.start, children: [bar(.7, 14), const SizedBox(height: 8), bar(.45, 12)])),
            ]),
          ),
      ]),
    );
  }
}

/// The next step, floating over a long screen.
class KitDock extends StatelessWidget {
  const KitDock({super.key, required this.title, required this.action});
  final String title;
  final Widget action;

  @override
  Widget build(BuildContext context) {
    final k = Kit.of(context);
    return Center(
      heightFactor: 1,
      child: Container(
        constraints: const BoxConstraints(maxWidth: 560),
        padding: const EdgeInsetsDirectional.fromSTEB(14, 5, 5, 5),
        decoration: BoxDecoration(
          color: k.surface,
          borderRadius: BorderRadius.circular(18),
          border: Border.all(color: k.line),
          boxShadow: const [BoxShadow(color: Color(0x26101820), offset: Offset(0, 6), blurRadius: 20)],
        ),
        child: Row(children: [
          Expanded(
            child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.start, children: [
              Text(AppLocalizations.of(context).kitNextStep, style: Kt.small.copyWith(color: k.muted)),
              Text(isolateLtr(title), maxLines: 1, overflow: TextOverflow.ellipsis, style: Kt.strong.copyWith(color: k.text)),
            ]),
          ),
          const SizedBox(width: 10),
          action,
        ]),
      ),
    );
  }
}

/// A sheet from the bottom on a phone, a dialog in the middle on a wide screen.
Future<R?> showKitSheet<R>(BuildContext context, {required String title, required List<Widget> children}) {
  final k = Kit.of(context), wide = kitWide(context);
  Widget body(BuildContext context) => SafeArea(
    top: false,
    child: SingleChildScrollView(
      padding: EdgeInsets.fromLTRB(20, wide ? 22 : 10, 20, 18 + MediaQuery.viewInsetsOf(context).bottom),
      child: Column(mainAxisSize: MainAxisSize.min, crossAxisAlignment: CrossAxisAlignment.stretch, children: [
        if (!wide)
          Center(child: Container(width: 36, height: 4, margin: const EdgeInsets.only(bottom: 14), decoration: BoxDecoration(color: k.tonal, borderRadius: BorderRadius.circular(2)))),
        Semantics(header: true, child: Text(isolateLtr(title), style: Kt.sheetTitle.copyWith(color: k.text))),
        ...children,
      ]),
    ),
  );
  if (wide) {
    return showDialog<R>(
      context: context,
      barrierColor: k.scrim,
      builder: (context) => Dialog(
        backgroundColor: k.surface,
        shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(24)),
        child: ConstrainedBox(constraints: const BoxConstraints(maxWidth: 480), child: body(context)),
      ),
    );
  }
  return showModalBottomSheet<R>(
    context: context,
    isScrollControlled: true,
    backgroundColor: k.surface,
    barrierColor: k.scrim,
    constraints: BoxConstraints(maxWidth: 480, maxHeight: MediaQuery.sizeOf(context).height * .92),
    shape: const RoundedRectangleBorder(borderRadius: BorderRadius.vertical(top: Radius.circular(24))),
    builder: body,
  );
}
