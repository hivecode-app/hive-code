# /// script
# requires-python = ">=3.11"
# dependencies = ["picosvg==0.22.3", "fonttools==4.59.0"]
# ///
"""The icons of the new design: assets/fonts/HiveIcons.ttf and lib/theme/icons_new.dart.

Hugeicons (free, stroke rounded, MIT), one glyph for every name in tool/gen_icons.sh. The lines are turned into
outlines, since a font has no strokes. Run: uv run tool/gen_new_icons.py
"""
import io, json, re, tarfile, urllib.request
from pathlib import Path

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.cu2quPen import Cu2QuPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.svgLib.path import parse_path
from picosvg.svg import SVG

SOURCE = "https://registry.npmjs.org/@iconify-json/hugeicons/-/hugeicons-1.2.37.tgz"
APP = Path(__file__).resolve().parent.parent
ICONS = dict(pair.split("=") for pair in """
web=globe-02 screenshot=maximize-screen movie=film-01 audio_file=file-audio table_chart=table folder_zip=folder-zip
play_circle=play-circle videocam=video-01 download=download-01 zoom_in=zoom-in zoom_out=zoom-out pause=pause
search=search-01 do_not_disturb_on=minus-sign-circle more_vert=more-vertical more_horiz=more-horizontal warning=alert-02
home=home-03 chat=bubble-chat view_kanban=kanban account_tree=hierarchy-square-01 local_shipping=delivery-truck-01
smart_toy=robot-01 directions_car=car-01 build=wrench-01 graphic_eq=audio-wave-01 explore=compass-01 shield=shield-01
folder_shared=folder-shared-01 radio_button_unchecked=circle front_hand=hand progress_activity=loading-03
block=unavailable autorenew=refresh bedtime=moon-02 play_arrow=play check=tick-02 check_circle=checkmark-circle-02
expand_more=arrow-down-01 history=clock-04 edit_square=pencil-edit-02 arrow_forward=arrow-right-02
done_all=tick-double-02 schedule=clock-01 error=alert-circle description=file-02 edit=pencil-edit-01
open_in_new=link-square-02 call_merge=git-merge checklist=check-list content_copy=copy-01 content_paste=clipboard-paste
forward=arrow-turn-forward attach_file=attachment-01 photo_camera=camera-01 mic=mic-01 mic_off=mic-off-01 send=sent
stop_circle=stop-circle add=plus-sign dns=server-stack-01 close=cancel-01 lock=square-lock-01 sms=message-01
dark_mode=moon-02 light_mode=sun-03 settings=settings-01 sync=refresh wifi_off=wifi-off-01
notifications_off=notification-off-01 cloud_off=cloud-off image=image-01 picture_as_pdf=pdf-01 draft=file-edit
reply=undo-02 arrow_downward=arrow-down-02 keyboard_arrow_down=arrow-down-01 chevron_left=arrow-left-01
nights_stay=moon-cloud info=information-circle terminal=computer-terminal-01 code=source-code refresh=refresh
remove=minus-sign undo=undo-02 bug_report=bug-02 palette=paint-board quickreply=bubble-chat-spark
format_quote=quote-up select_all=select-01 share=share-08 keyboard=keyboard person=user devices=laptop-phone-sync
tune=preference-horizontal text_fields=text-font help=help-circle fingerprint=finger-print passkey=key-02 link=link-01
logout=logout-01 system_update=system-update-02 architecture=blueprint payments=payment-01 flight=airplane-01
health_and_safety=health monitor_heart=activity-02 group=user-multiple domain=building-03 expand_less=arrow-up-01
sort=sorting-05 folder=folder-01 push_pin=pin chevron_right=arrow-right-01 task_alt=checkmark-circle-01
list=left-to-right-list-bullet pending=more-horizontal-circle-01 lightbulb=idea-01 call=call campaign=megaphone-01
dashboard=dashboard-square-02 fact_check=task-done-01 forum=bubble-chat hub=share-knowledge lan=hierarchy
psychology=brain-02 receipt_long=invoice-01 record_voice_over=voice rocket_launch=rocket-01 route=route-01
smartphone=smart-phone-01 animation=sparkles done=tick-02 hourglass_bottom=hourglass running_with_errors=alert-circle
forward_to_inbox=mail-send-01 arrow_back=arrow-left-02 data_usage=pie-chart bookmark_add=bookmark-add-01
manage_search=file-search group_add=user-add-01 account_circle=user-circle notifications=notification-01
notifications_active=notification-01 translate=translate contrast=contrast key=key-01 rule=task-01 memory=cpu
radio_button_checked=radio-button rate_review=comment-01 contact_support=bubble-chat-question hourglass_top=hourglass
arrow_upward=arrow-up-02 add_task=task-add-01 merge=git-merge hourglass_empty=hourglass science=test-tube-01
flag=flag-02 menu_book=book-open-01 space_dashboard=dashboard-square-01 hive=hive
""".split())


# The logo (make_icons.mjs has its shape), in the 24 units of the others.
HIVE = """<g transform="translate(-1 -1) scale(.26)"><path stroke-width="5" stroke-linejoin="round" stroke="#000" d="M38.5,14.64 L38.5,37.5
L61.5,37.5 L61.5,14.64 L86.373,29 L86.373,71 L61.5,85.36 L61.5,62.5 L38.5,62.5 L38.5,85.36 L13.627,71 L13.627,29 Z"/></g>"""


def glyph(svg: str):
    pen = TTGlyphPen(None)
    draw = TransformPen(Cu2QuPen(pen, 0.6, reverse_direction=True), (1000 / 24, 0, 0, -1000 / 24, 0, 1000))
    for shape in SVG.fromstring(svg).topicosvg().shapes():
        parse_path(shape.as_path().d, draw)
    return pen.glyph()


def main():
    names = re.search(r"names=\(([^)]*)\)", (APP / "tool/gen_icons.sh").read_text())[1].split()
    assert set(names) <= set(ICONS), f"no new icon for {sorted(set(names) - set(ICONS))}"
    archive = tarfile.open(fileobj=io.BytesIO(urllib.request.urlopen(SOURCE).read()))
    data = json.load(archive.extractfile("package/icons.json"))
    data["icons"]["hive"] = {"body": HIVE}
    missing = {n: s for n, s in ICONS.items() if s not in data["icons"] and s not in data.get("aliases", {})}
    assert not missing, missing
    glyphs, cmap = {".notdef": TTGlyphPen(None).glyph()}, {}
    sources = sorted(set(ICONS.values()))
    for i, source in enumerate(sources):
        icon = data["icons"].get(source) or data["icons"][data["aliases"][source]["parent"]]
        glyphs[source] = glyph(f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">{icon["body"].replace("currentColor", "#000")}</svg>')
        cmap[0xE000 + i] = source
    fb = FontBuilder(1000, isTTF=True)
    fb.setupGlyphOrder(list(glyphs))
    fb.setupCharacterMap(cmap)
    fb.setupGlyf(glyphs)
    fb.setupHorizontalMetrics({n: (1000, getattr(g, "xMin", 0) or 0) for n, g in glyphs.items()})
    fb.setupHorizontalHeader(ascent=1000, descent=0)
    fb.setupOS2(sTypoAscender=1000, sTypoDescender=0, usWinAscent=1000, usWinDescent=0)
    fb.setupNameTable({"familyName": "HiveIcons", "styleName": "Regular", "copyright": "Hugeicons, MIT license"})
    fb.setupPost()
    fb.font["head"].created = fb.font["head"].modified = 0
    fb.font.recalcTimestamp = False
    fb.save(APP / "assets/fonts/HiveIcons.ttf")
    code = {s: c for c, s in cmap.items()}
    (APP / "lib/theme/icons_new.dart").write_text(
        "// GENERATED by tool/gen_new_icons.py. The icons of the new design: Hugeicons, stroke rounded (MIT).\n"
        "import 'package:flutter/widgets.dart';\n\nconst Map<String, IconData> kNewIcons = {\n"
        + "".join(f"  '{n}': IconData(0x{code[ICONS[n]]:x}, fontFamily: 'HiveIcons'),\n" for n in [*names, *(x for x in ICONS if x not in names)])
        + "};\n")


main()
