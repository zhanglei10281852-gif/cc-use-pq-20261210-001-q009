import { review } from './review.mjs';

const dispositionLabels = Object.freeze({
  approved: '可放行',
  blocked: '阻止放行',
  inconclusive: '证据不足',
});
const stageLabels = Object.freeze({
  valid: '读数有效',
  uncertain: '读数待核查',
});
const routes = Object.freeze({
  battery: '动力电池',
  optical: '光伏材料',
  mixed: '混合料',
  review: '人工复核',
});
const eventLabels = Object.freeze({
  ...stageLabels,
  ...routes,
  begin: '开始扫描',
  commit: '确认工位',
  end: '扫描完成',
});
const terminationLabels = Object.freeze({
  complete: '已结束',
  'guest-error': '控制器异常退出',
  deadline: '达到时限',
  'trace-limit': '达到取证容量上限',
  'stdout-limit': '达到输出容量上限',
  cancelled: '已取消',
  signal: '进程中止',
});

function showLabel(labels, value) {
  return Object.hasOwn(labels, value) ? labels[value] : '未知';
}

function localizedPath(value) {
  return value.length === 0 ? '无可归属路径' : value.map((event) => showLabel(eventLabels, event)).join(' → ');
}

function describeSide(name, side) {
  const { analysis, capture } = side;
  const route = analysis.route === null ? '未证实' : showLabel(routes, analysis.route);
  const phase = analysis.phase === null ? '未证实' : showLabel(stageLabels, analysis.phase);
  return [
    '- ' + name + ' · ' + showLabel(terminationLabels, capture.termination) +
      ' · ' + phase + ' · 工位 ' + route,
    '- 观察路径 · ' + localizedPath(analysis.path),
    '- 扫描区间指令记录 ' + analysis.cycleInstructionCount + ' 条 · 原始日志 ' + capture.traceBytes + ' 字节',
  ];
}

function explain(reason) {
  const sideName = reason.side === 'reference' ? '参考固件' : '待验固件';
  if (reason.code === 'path-changed') {
    return '- 两版路径存在差异。';
  }
  if (reason.code === 'phase') {
    return '- ' + sideName + '的扫描状态为' + showLabel(stageLabels, reason.observed) +
      '，工况要求' + showLabel(stageLabels, reason.expected) + '。';
  }
  if (reason.code === 'route') {
    return '- ' + sideName + '进入' + showLabel(routes, reason.observed) +
      '，工况要求进入' + showLabel(routes, reason.expected) + '。';
  }
  if (reason.code === 'unverified-observation') {
    const counts = Object.entries(reason.observed).map(([name, count]) => name + ' × ' + count);
    return '- ' + sideName + '的证据缺口 · ' + counts.join('、') + '。';
  }
  return '- ' + sideName + '有待核实的运行记录。';
}

export async function operatorNote(archive, id) {
  const report = await archive.read(id);
  await review(archive, id);
  const output = [
    '# 固件放行记录',
    '',
    '工况组 ' + report.suite.id + ' · ' + showLabel(dispositionLabels, report.summary.decision),
    '',
    '证据编号 `' + report.id + '`',
    '',
    '参考构件 `' + report.controllers.reference.buildId + '`',
    '',
    '待验构件 `' + report.controllers.candidate.buildId + '`',
    '',
    '可放行 ' + report.summary.counts.approved + ' 个，阻止放行 ' + report.summary.counts.blocked +
      ' 个，证据不足 ' + report.summary.counts.inconclusive + ' 个。',
  ];
  for (const item of report.cases) {
    output.push(
      '',
      '## ' + item.id + ' · ' + showLabel(dispositionLabels, item.decision),
      '',
      ...describeSide('参考固件', item.reference),
      ...describeSide('待验固件', item.candidate),
      ...item.reasons.map(explain),
    );
  }
  return output.join('\n') + '\n';
}

