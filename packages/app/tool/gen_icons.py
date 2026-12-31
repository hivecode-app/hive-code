# /// script
# requires-python = ">=3.11"
# dependencies = ["picosvg==0.22.3", "fonttools==4.59.0"]
# ///
"""The app's icons: assets/fonts/HiveIcons.ttf, lib/theme/icons.dart, and Android's own drawables. And every Lucide icon,
for the circle of a project: assets/fonts/ProjectIcons.ttf and lucide-names.txt, here and in hq.

Lucide (ISC), by the Material Symbols names that the screens and org.yaml `symbol` use. To add an icon, add
name=lucide-name to ICONS and run: uv run tool/gen_icons.py. The lines are turned into outlines, since a font has no
strokes.
"""
import io, json, tarfile, urllib.request
from multiprocessing import Pool
from pathlib import Path

from fontTools.fontBuilder import FontBuilder
from fontTools.pens.cu2quPen import Cu2QuPen
from fontTools.pens.transformPen import TransformPen
from fontTools.pens.ttGlyphPen import TTGlyphPen
from fontTools.svgLib.path import parse_path
from picosvg.svg import SVG

SOURCE = "https://registry.npmjs.org/@iconify-json/lucide/-/lucide-1.2.171.tgz"
APP = Path(__file__).resolve().parent.parent
ICONS = dict(pair.split("=") for pair in """
web=globe screenshot=scan movie=film audio_file=file-headphone table_chart=table folder_zip=folder-archive
play_circle=circle-play videocam=video download=download zoom_in=zoom-in zoom_out=zoom-out pause=pause search=search
do_not_disturb_on=circle-minus more_vert=ellipsis-vertical more_horiz=ellipsis warning=triangle-alert home=house
chat=message-circle view_kanban=square-kanban account_tree=network local_shipping=truck smart_toy=bot directions_car=car
build=wrench graphic_eq=audio-lines explore=compass shield=shield folder_shared=folder-user radio_button_unchecked=circle
front_hand=hand progress_activity=loader-circle block=ban autorenew=refresh-cw bedtime=moon play_arrow=play check=check
check_circle=circle-check expand_more=chevron-down history=history edit_square=square-pen arrow_forward=arrow-right
done_all=check-check schedule=clock error=circle-alert description=file-text edit=pencil open_in_new=external-link
call_merge=git-merge checklist=list-checks content_copy=copy content_paste=clipboard-paste forward=forward
attach_file=paperclip photo_camera=camera mic=mic mic_off=mic-off send=send-horizontal stop_circle=circle-stop add=plus dns=server
close=x lock=lock sms=message-square-text dark_mode=moon light_mode=sun settings=settings sync=refresh-cw
wifi_off=wifi-off notifications_off=bell-off cloud_off=cloud-off image=image picture_as_pdf=file-type draft=file
reply=reply arrow_downward=arrow-down keyboard_arrow_down=chevron-down chevron_left=chevron-left nights_stay=moon-star
info=info terminal=square-terminal code=code refresh=rotate-cw remove=minus undo=undo-2 bug_report=bug palette=palette
quickreply=message-circle-reply format_quote=quote select_all=text-select share=share-2 keyboard=keyboard person=user
devices=monitor-smartphone tune=sliders-horizontal text_fields=a-large-small help=circle-question-mark
fingerprint=fingerprint passkey=key-round link=link logout=log-out system_update=circle-arrow-down
architecture=drafting-compass payments=banknote flight=plane health_and_safety=shield-plus monitor_heart=heart-pulse
group=users domain=building-2 expand_less=chevron-up sort=arrow-down-wide-narrow folder=folder push_pin=pin
chevron_right=chevron-right task_alt=circle-check-big list=list pending=circle-ellipsis lightbulb=lightbulb call=phone
campaign=megaphone dashboard=layout-dashboard fact_check=clipboard-check forum=messages-square hub=waypoints
lan=ethernet-port psychology=brain receipt_long=receipt-text record_voice_over=speech rocket_launch=rocket route=route
smartphone=smartphone animation=sparkles done=check hourglass_bottom=hourglass running_with_errors=clock-alert
forward_to_inbox=mails arrow_back=arrow-left data_usage=chart-pie bookmark_add=bookmark-plus
manage_search=text-search group_add=user-plus account_circle=circle-user notifications=bell
notifications_active=bell-ring translate=languages contrast=contrast key=key rule=scan-eye memory=cpu
radio_button_checked=circle-check rate_review=scan-eye contact_support=message-circle-question-mark
hourglass_top=hourglass arrow_upward=arrow-up add_task=list-plus merge=git-merge hourglass_empty=hourglass
science=flask-conical flag=flag menu_book=book-open space_dashboard=layout-panel-left fitness_center=dumbbell travel_explore=earth draw=pen-line storefront=store verified=badge-check bolt=zap hive=hive
""".split())

# These point along the reading direction, so Flutter mirrors them in Hebrew. Not arrow_back, arrow_forward and the
# chevrons: the screens choose those by direction (backIcon, flowIcon, chevronIcon). Not a check mark, a magnifier or a
# question mark either: they look the same in Hebrew.
MIRRORED = set("""send reply quickreply forward undo open_in_new logout list add_task sort content_paste
call_merge merge""".split())

# Drawn by Android itself, in notifications and quick settings.
DRAWABLES = """build do_not_disturb_on explore folder_shared front_hand graphic_eq link local_shipping nights_stay shield
smart_toy""".split()


# The logo (make_icons.mjs has its shape), in the 24 units of the others.
HIVE = """<g transform="translate(-1 -1) scale(.26)"><path stroke-width="5" stroke-linejoin="round" stroke="#000" d="M38.5,14.64 L38.5,37.5
L61.5,37.5 L61.5,14.64 L86.373,29 L86.373,71 L61.5,85.36 L61.5,62.5 L38.5,62.5 L38.5,85.36 L13.627,71 L13.627,29 Z"/></g>"""


def load() -> dict[str, str]:
    """Every Lucide icon as an SVG, by name, and the logo."""
    archive = tarfile.open(fileobj=io.BytesIO(urllib.request.urlopen(SOURCE).read()))
    data = json.load(archive.extractfile("package/icons.json"))
    bodies = {name: icon["body"] for name, icon in data["icons"].items()}
    bodies |= {name: bodies[alias["parent"]] for name, alias in data["aliases"].items() if set(alias) == {"parent"}}
    bodies["hive"] = HIVE
    return {name: f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">{body.replace("currentColor", "#000")}</svg>' for name, body in bodies.items()}


def outlines(svg: str) -> list[str]:
    return [shape.as_path().d for shape in SVG.fromstring(svg).topicosvg().shapes()]


def glyph(svg: str):
    pen = TTGlyphPen(None)
    draw = TransformPen(Cu2QuPen(pen, 0.6, reverse_direction=True), (1000 / 24, 0, 0, -1000 / 24, 0, 1000))
    for d in outlines(svg):
        parse_path(d, draw)
    return pen.glyph()


def build_font(svgs: dict[str, str], family: str, target: Path) -> dict[str, int]:
    """Writes a font with a glyph for each icon, and returns their code points."""
    codes = {name: 0xE000 + i for i, name in enumerate(sorted(svgs))}
    with Pool(4) as pool:
        glyphs = {".notdef": TTGlyphPen(None).glyph()} | dict(zip(codes, pool.map(glyph, [svgs[name] for name in codes], chunksize=16)))
    fb = FontBuilder(1000, isTTF=True)
    fb.setupGlyphOrder(list(glyphs))
    fb.setupCharacterMap({code: name for name, code in codes.items()})
    fb.setupGlyf(glyphs)
    fb.setupHorizontalMetrics({n: (1000, getattr(g, "xMin", 0) or 0) for n, g in glyphs.items()})
    fb.setupHorizontalHeader(ascent=1000, descent=0)
    fb.setupOS2(sTypoAscender=1000, sTypoDescender=0, usWinAscent=1000, usWinDescent=0)
    fb.setupNameTable({"familyName": family, "styleName": "Regular", "copyright": "Lucide Icons and Contributors, ISC license"})
    fb.setupPost()
    fb.font["head"].created = fb.font["head"].modified = 0
    fb.font.recalcTimestamp = False
    fb.save(target)
    return codes


def drawable(name: str, svg: str) -> str:
    paths = "".join(f'    <path\n        android:fillColor="@android:color/white"\n        android:pathData="{d}" />\n' for d in outlines(svg))
    return f"""<?xml version="1.0" encoding="utf-8"?>
<!-- GENERATED by tool/gen_icons.py: Lucide "{ICONS[name]}" (ISC), for the name "{name}". -->
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="24dp"
    android:height="24dp"
    android:viewportWidth="24"
    android:viewportHeight="24">
{paths}</vector>
"""


def main():
    svgs = load()
    codes = build_font({source: svgs[source] for source in ICONS.values()}, "HiveIcons", APP / "assets/fonts/HiveIcons.ttf")
    line = lambda name: f"  '{name}': IconData(0x{codes[ICONS[name]]:x}, fontFamily: 'HiveIcons'{', matchTextDirection: true' if name in MIRRORED else ''}),\n"
    (APP / "lib/theme/icons.dart").write_text(
        "// GENERATED by tool/gen_icons.py. The app's icons: Lucide (ISC), by Material Symbols name.\n"
        "import 'package:flutter/widgets.dart';\n\nconst Map<String, IconData> kIcons = {\n" + "".join(map(line, ICONS)) + "};\n")
    for name in DRAWABLES:
        (APP / f"android/app/src/main/res/drawable/ic_ms_{name}.xml").write_text(drawable(name, svgs[ICONS[name]]))

    # Read only when a project has an icon, so it is not in pubspec's fonts. The icon on line i is the code point U+E000 + i.
    # An alias is the same drawing under another name: once is enough.
    del svgs["hive"]
    first: dict[str, str] = {}
    for name, svg in svgs.items():
        first.setdefault(svg, name)
    codes = build_font({name: svg for svg, name in first.items()}, "ProjectIcons", APP / "assets/fonts/ProjectIcons.ttf")
    for target in [APP / "assets/lucide-names.txt", APP.parent / "hq/src/lucide-names.txt"]:
        target.write_text("\n".join(codes) + "\n")


if __name__ == "__main__":
    main()
