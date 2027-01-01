# -*- coding: utf-8 -*-
"""生成「方块映射表」界面要用的静态资源（不入库，随打包放到 gui/ 下）：
  gui/block_icons/<短名>.png   303 个 16x16 方块图标（从 res/atlases/vanilla.png 裁出，颜色/图标与引擎同一份图集）
  gui/block_names_zh.json      minecraft:xxx → Minecraft 中文名（取自游戏自带的 zh_cn.json）

用法（在 ObjToSchematic 目录下）：
  python gui/build_block_assets.py --lang <路径\\zh_cn.json>
zh_cn.json 可从本机 MC 的 assets/objects 或 client jar 里取；
不传 --lang 时，中文名一栏退回英文短名（界面仍可用，只是不显示中文）。

图标选择规则：优先 north（侧面）贴图，没有则按 east/up/south/west/down 顺序找第一张。
"""
import argparse
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))   # ObjToSchematic/
GUI = os.path.join(ROOT, 'gui')
ATLAS_JSON = os.path.join(ROOT, 'res', 'atlases', 'vanilla.atlas')
ATLAS_PNG = os.path.join(ROOT, 'res', 'atlases', 'vanilla.png')
PALETTE = os.path.join(ROOT, 'res', 'palettes', 'all.ts')


def palette_ids():
    """默认色板方块 id 列表（顺序 = all.ts，和引擎、界面目录一致）。"""
    ids = []
    with open(PALETTE, 'r', encoding='utf-8') as f:
        for line in f:
            line = line.split('//', 1)[0]
            for name in re.findall(r"'([a-z0-9_]+:[a-z0-9_]+)'", line):
                if name not in ids:
                    ids.append(name)
    return ids


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--lang', help='Minecraft zh_cn.json 路径（不传则中文名退回英文短名）')
    args = ap.parse_args()

    from PIL import Image   # 仅生成资源时需要 Pillow

    lang = {}
    if args.lang:
        with open(args.lang, 'r', encoding='utf-8') as f:
            lang = json.load(f)

    with open(ATLAS_JSON, 'r', encoding='utf-8') as f:
        atlas = json.load(f)
    textures = atlas['textures']
    blocks = {b['name']: b for b in atlas['blocks']}
    img = Image.open(ATLAS_PNG).convert('RGBA')

    ids = palette_ids()
    out_dir = os.path.join(GUI, 'block_icons')
    os.makedirs(out_dir, exist_ok=True)
    names = {}
    no_icon = []
    for bid in ids:
        zh = (lang.get('block.' + bid.replace(':', '.')) or '').replace('§', '').strip()
        names[bid] = zh or bid.split(':', 1)[1].replace('_', ' ')
        b = blocks.get(bid)
        tex = None
        if b:
            for face in ('north', 'east', 'up', 'south', 'west', 'down'):
                tn = b['faces'].get(face)
                if tn in textures:
                    tex = textures[tn]
                    break
        if not tex:
            no_icon.append(bid)
            continue
        # 图集每格 48px（16px 贴图平铺 3×3），格子起点就是贴图
        x, y = 48 * tex['atlasColumn'], 48 * tex['atlasRow']
        short = bid.split(':', 1)[1]
        img.crop((x, y, x + 16, y + 16)).save(os.path.join(out_dir, short + '.png'), optimize=True)

    with open(os.path.join(GUI, 'block_names_zh.json'), 'w', encoding='utf-8') as f:
        json.dump(names, f, ensure_ascii=False, indent=0)

    print('blocks=%d icons=%d no_icon=%s' % (len(ids), len(os.listdir(out_dir)), no_icon or '[]'))


if __name__ == '__main__':
    sys.exit(main())
