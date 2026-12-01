# 图标来源

1. 从 DeepSeek Harness 图标精灵表的 `ICON_SYMBOLS` 取出要使用的字形。
2. 将几何数据展开为 `{ size, viewBox, body }`，按名称存入 `src/client/ui/icons.js`。只收录界面用到的图标，运行时直接读取这份清单。
3. `terminal`、`server`、`key`、`tunnel`、`file` 是本项目补绘的五个字形，沿用 16×16 网格、1px 描边、圆头圆角和 `currentColor`。
