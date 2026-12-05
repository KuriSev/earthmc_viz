#!/usr/bin/env python3
"""从 CHANGELOG.md 提取指定 tag 的条目，供 GitHub Release 说明使用。

用法：python3 scripts/changelog.py v0.2.1
找不到对应小节时输出一句提示，不阻断发布。
"""
import pathlib
import re
import sys

ROOT = pathlib.Path(__file__).resolve().parent.parent


def extract(text: str, tag: str) -> str | None:
    """返回 `## [tag] ...` 到下一个 `## ` 之间的内容；没有该小节时返回 None。"""
    heading = re.search(r"^##\s+\[?" + re.escape(tag) + r"\]?.*$", text, re.M)
    if not heading:
        return None
    rest = text[heading.end():]
    nxt = re.search(r"^##\s+", rest, re.M)
    body = rest[:nxt.start()] if nxt else rest
    return body.strip()


def main() -> None:
    if len(sys.argv) != 2:
        sys.exit("usage: changelog.py <tag>")
    try:
        sys.stdout.reconfigure(encoding="utf-8")
    except AttributeError:
        pass

    tag = sys.argv[1]
    path = ROOT / "CHANGELOG.md"
    if not path.exists():
        print(f"本版本未找到 CHANGELOG.md（{tag}）。")
        return

    body = extract(path.read_text(encoding="utf-8"), tag)
    if body is None:
        print(f"本版本未在 CHANGELOG.md 中找到 `{tag}` 条目。")
    else:
        print(body)


if __name__ == "__main__":
    main()
