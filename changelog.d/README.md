# changelog.d/ —— CHANGELOG 碎片

`CHANGELOG.md` 是「每单都要写一次」的单点文件：所有分支都往同一个位置（最新版本段之前）
追加条目，git 只能报冲突（#135 合并时唯一的冲突文件）。从 #139 起改成每单一个碎片文件。

## 约定

- 文件名：`<单号>.md`，单号是纯数字、**不带前导零**、不带 `#`。例：`139.md`。
  只认 `^\d+\.md$`，其它文件（本 README、临时草稿）不会被当成碎片。
- 正文：这一单要进 CHANGELOG 的那一到几条 bullet，每条以 `- ` 开头。
  二级说明照旧用两格缩进的 `- `，缩进会被原样保留。
- 一行条目都不写就发版：脚本会跳过该碎片、报错并**不移动**它，先补内容。

```markdown
- #139：CHANGELOG 碎片化 —— 每单写 `changelog.d/139.md`，发版按单号升序拼装。
  - `scripts/changelog-release.mjs`：读碎片、拼段、插到最新版本段之前、碎片移进 `.released/`。
```

## 发版

```bash
node scripts/changelog-release.mjs --dry-run   # 先看要写什么
node scripts/changelog-release.mjs             # 真写：拼段 + 移动碎片
```

- 碎片按**单号数值升序**拼成 `## <YYYY-MM-DD>` 一段，插到 `CHANGELOG.md` 现有最新版本段之前。
- 拼完把碎片移到 `changelog.d/.released/<日期>-<单号>.md`：移动、不删，留痕可查。
- 无碎片时打印「无碎片，未改动」并以退出码 1 结束 —— no-op 不是成功。
- 发版提交请用 `chore(release): ...` 作为 subject：判据 `changelog-fragment-only` 只认这个前缀
  改 `CHANGELOG.md`。普通单直接改 `CHANGELOG.md` 会被判 FAIL。

## 历史不回填

`CHANGELOG.md` 里已有的条目保持原样，不为对齐本约定重写。碎片化只对 #139 之后的新单生效。
