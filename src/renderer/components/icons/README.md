# Menu icons

Original icons for the app's modules, drawn for this project (MIT, like the rest
of the code). Lucide stays for everyday actions such as add, edit and print.

- 24 x 24 grid, 2-unit line, round ends, corner radius 2, nothing outside 2 to 22.
- They use `currentColor`, so they follow the text colour and the theme.
- Hidden from screen readers unless you pass `title` or `aria-label`.

`icons.json` holds the shapes and `icon-style.json` the style rules. To add an
icon, add it to `icons.json`, copy a file in `icons/`, draw the same shapes, and
export it from `index.ts`. Draw it yourself: never copy paths from another set.
