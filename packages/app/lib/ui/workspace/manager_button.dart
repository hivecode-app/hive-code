// The main manager, one tap away: a button that floats over every page of the new design that has no conversation of
// its own on it.
import 'package:flutter/material.dart';

import '../../data/backend.dart';
import '../../data/store.dart';
import '../../l10n/app_localizations.dart';
import '../common.dart';
import '../kit/kit.dart';
import '../nav.dart';

String? _manager(BuildContext context) {
  final d = StoreScope.of(context).data;
  return d != null && d.switchOn(CompanyData.kNewDesign) && d.identities.containsKey(d.managerId) ? d.managerId : null;
}

/// The room a list leaves at its end, so its last row can scroll clear of the button.
double managerGap(BuildContext context) => _manager(context) == null ? 0 : 84;

class WithManager extends StatelessWidget {
  const WithManager({super.key, required this.child, this.show = true});
  final Widget child;
  final bool show;

  @override
  Widget build(BuildContext context) => Stack(fit: StackFit.expand, children: [
    child,
    if (show)
      if (_manager(context) case final id?) PositionedDirectional(end: 16, bottom: 16, child: ManagerButton(id)),
  ]);
}

class ManagerButton extends StatelessWidget {
  const ManagerButton(this.id, {super.key});
  final String id;

  @override
  Widget build(BuildContext context) {
    final l = AppLocalizations.of(context), k = Kit.of(context), name = StoreScope.of(context).data!.who(id).name;
    return DecoratedBox(
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(99),
        boxShadow: const [BoxShadow(color: Color(0x33101820), offset: Offset(0, 4), blurRadius: 14)],
      ),
      child: Material(
        color: k.ink,
        borderRadius: BorderRadius.circular(99),
        child: KitTap(
          radius: 99,
          minHeight: 52,
          button: true,
          label: l.talkTo(name),
          onTap: () => Nav.chat(context, id, focus: true),
          child: Padding(
            padding: const EdgeInsetsDirectional.fromSTEB(16, 0, 20, 0),
            child: Row(mainAxisSize: MainAxisSize.min, spacing: 8, children: [
              Ic('mic', size: 22, color: k.onInk),
              ExcludeSemantics(child: Text(isolateLtr(l.toLead(name)), style: Kt.strong.copyWith(color: k.onInk))),
            ]),
          ),
        ),
      ),
    );
  }
}
