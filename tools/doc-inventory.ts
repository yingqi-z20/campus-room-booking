// Identify the reference tables by their headers. The template comparison also has
// a 变量 column, but its defaults are headed 程序默认.
const companion = { 变量: '默认', 表: '分组', 任务: '频率' };

/** Collect whole code spans in the name column, including lists in a single cell. */
export function referenceNames(prose: string, heading: keyof typeof companion): Set<string> {
  const names = new Set<string>();
  const lines = prose.split('\n');
  let column = -1;
  for (const [index, line] of lines.entries()) {
    if (!line.startsWith('|')) {
      column = -1;
      continue;
    }
    const cells = line.split(/(?<!\\)\|/).map((cell) => cell.trim());
    if (/^\|\s*:?-+\s*:?\s*\|/.test(lines[index + 1] ?? '')) {
      column = cells.includes(companion[heading]) ? cells.indexOf(heading) : -1;
      continue;
    }
    if (column < 0) continue;
    for (const match of (cells[column] ?? '').matchAll(/`([\w-]+)`/g)) {
      names.add(match[1]!);
    }
  }
  return names;
}
