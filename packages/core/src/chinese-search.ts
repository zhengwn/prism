import type { DocumentRef } from '@prism/contracts';
import { normalize } from './search-input.js';

// Small, inspectable vocabulary of interchangeable expressions. Each group
// contributes at most the original span's length, even if several variants hit.
const startupFailures = ['无法启动', '启动不了', '打开不了', '打不开', '无法打开', '不能启动', '启动失败', '无法运行', '不启动', '没有启动'];
const equivalents = [
  ['安装', '装机'], ['更新', '升级'], ['崩溃', '闪退'], ['报错', '错误'], ['失败', '故障'],
  startupFailures,
  ['很慢', '缓慢', '过慢'],
  ['黑屏', '不亮', '无信号', '没有画面'], ['网络中断', '断线', '断网', '掉线'],
  ['接着传', '继续上传', '断点续传', '续传'], ['接着', '继续'],
  ['硬盘', '磁盘', '系统盘'], ['空间不足', '空间不够', '空间已满', '占满'],
  ['恢复', '还原'], ['占用', '使用率', '用量'], ['检索', '查找', '搜索'],
  ['导入', '载入'], ['异常', '故障'], ['删除', '移除'], ['延迟', '时延'],
  ['配置', '设置'], ['凭证', '凭据'], ['版本回退', '版本回滚'], ['支持', '兼容'],
  ['费用', '花费'], ['差旅', '出差'], ['付款', '支付'], ['退款', '退费'],
  ['预订', '预约'], ['取消', '撤销'], ['步骤', '流程'], ['原因', '缘由'],
  ['旧版', '旧版本', '历史版本'], ['草案', '草稿'], ['作废', '废弃', '失效'],
  ['遗失', '丢失', '弄丢', '不见'], ['图像', '画面'], ['无声', '没有声音', '没声音', '没声'],
  ['下雨', '雨天', '降雨'], ['改到', '移到', '换到', '转到'], ['延期', '延长', '续期'],
  ['无法参加', '去不了', '不能参加', '无法到场'], ['最多', '上限'], ['最少', '下限'],
  ['不能', '无法'], ['不支持', '不兼容'], ['丢了', '遗失', '丢失'],
  ['叶子', '叶片'], ['观鸟', '鸟类观察', '鸟类观测', '鸟类调查'], ['酸味', '太酸', '偏酸'],
];
const words = new Intl.Segmenter('zh', { granularity: 'word' });
const han = /\p{Script=Han}/u;
const filler = /上次|这次|最后|之前|之后|后来|哪里|哪儿|多久|几个人|几个|请问|麻烦|一下|到底|为什么|怎么样|怎么办|(?:怎么|如何)(?:解决|处理)?|是什么|什么|哪些|是否|现在|可以|需要|多少|几天|多长|起来|(?<!不)了|[的吗呢呀啊]/gu;
const token = /\p{Script=Han}+|[a-z0-9_]+(?:[.:/-][a-z0-9_]+|[+#]+[a-z0-9_]*)*/gu;
const durations = /(?:[零〇一二两三四五六七八九十百千万]+|\d+)(?:天|周|个月|小时|分钟)半?/gu;
const retired = /已废弃|已作废|已废止|已停用|已撤销|已失效|不再适用|过期版本|历史草案|(?:^|[（(【\s])(?:旧版|历史版本(?=$|[）)】\s]))|\b(?:deprecated|obsolete)\b/iu;
const negation = /(?:非|未|无|没有?|不(?:再)?(?:是|算是?|属于?)?)/u;
const effective = /(?:现行|已生效|当前有效)+/u;
const quoted = /(?:“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|"[^"]*"|'[^']*'|＂[^＂]*＂|＇[^＇]*＇)/u;
// Skip a whole denial such as 非当前有效的“正式版” before checking either
// kind of marker. A separate 已生效 after 非“正式版” or 非正式版 still counts.
const statusMarker = new RegExp(
  `${negation.source}\\s*(?:${effective.source}的\\s*)?${quoted.source}` +
  `|(?:(${negation.source})[\\s"'“‘「『＂＇]*)?(?:(${retired.source})|(正式版|${effective.source}(?:的?正式版)?))`, 'giu');

export function materialStatus(title: string, metadata: string[] = []) {
  // Explicit status values and tags can be terse. A guide titled e.g.
  // “查看历史版本的方法” is not itself an old version.
  if (metadata.some(label => /^(?:历史(?:方案|通知|记录|版本)|废弃|废止|停用|作废|失效|已过期)$/u.test(label))) return 'historical';
  let current = false;
  for (const label of [title, ...metadata]) {
    for (const [, negated, historical, active] of label.matchAll(statusMarker)) {
      if (negated) continue;
      if (historical) return 'historical';
      if (active) current = true;
    }
  }
  if (current) return 'current';
}

export function statusAdjustment(status: ReturnType<typeof materialStatus>, query: string) {
  if (!status || retired.test(query) || /旧|原先|以前|当时|历史|过期|废弃|作废|废止|失效|停用|撤销|草案|草稿|试运行/u.test(query)) return 0;
  return status === 'historical' ? -18 : 3;
}

type Span = { start: number; end: number; variants: string[] };
type Part = { text: string; size: number; spans: Span[] };

// Overlapping pairs retain proper names and compounds split into single
// characters by ICU. Track positions so overlaps cannot inflate coverage.
function segment(text: string, vocabulary = equivalents): Part {
  const points = Array.from(text);
  const spans: Span[] = [];
  const add = (start: number, end: number, variants: string[]) => spans.push({ start, end, variants });
  if (points.length >= 2) {
    if (points.length > 2 && points[0] === '旧') add(0, 1, ['旧版', '历史', '原先', '已废弃', '已作废']);
    for (let i = 1; i < points.length; i++) add(i - 1, i + 1, [points[i - 1]! + points[i]!]);
    let offset = 0;
    for (const { segment } of words.segment(text)) {
      const length = Array.from(segment).length;
      if (length > 2) add(offset, offset + length, [segment]);
      offset += length;
    }
    for (const group of vocabulary) for (const variant of group) {
      const at = text.indexOf(variant);
      if (at < 0) continue;
      const start = Array.from(text.slice(0, at)).length;
      add(start, start + variant.length, group);
    }
  }
  return { text, size: points.length, spans };
}

type Group = {
  parts: Part[]; size: number; contextSize: number;
  required: string[]; alternatives: string[][];
};
const coverage = 0.70;

// A hit can miss at most 30% of a group's positions. Any window wider
// than that must intersect a matched span. Intersect these OR clauses in
// the authorized FTS query instead of loading every hit for a common pair.
function necessary(group: Pick<Group, 'parts' | 'size' | 'contextSize'>) {
  const width = Math.floor(group.size * (1 - coverage)) + 1;
  const clauses: string[][] = [];
  for (let start = group.contextSize; start + width <= group.size; start += width) {
    const words = new Set<string>();
    let offset = 0;
    for (const part of group.parts) {
      for (const span of part.spans) {
        if (offset + span.start < start + width && offset + span.end > start) {
          for (const term of span.variants) words.add(term);
        }
      }
      offset += part.size;
    }
    clauses.push([...words]);
  }
  return clauses;
}

// An operation or an explicit outcome must survive partial coverage.
// Keep short negations too, e.g. “连接不正常” cannot mean “连接正常”.
function conditions(term: string) {
  const clauses: string[][] = [];
  const guards = term.match(/安装|升级|更新|导入|导出|失败|不了|无法|不能|不启动|打不开|不支持|不兼容|不允许|不足|异常|错误|成功|正常|白屏|很慢|缓慢|过慢|黑屏|闪退|断网|无声|没声音|没有声音|丢失|遗失|(?:没有|[不没未无])\p{Script=Han}/gu);
  for (const guard of new Set(guards)) {
    const variants = new Set([guard]);
    for (const group of equivalents) {
      if (group.some(word => word.includes(guard) && term.includes(word))) {
        for (const word of group) variants.add(word);
      }
    }
    clauses.push([...variants]);
  }
  return clauses;
}

function parseGroup(term: string, unspaced: boolean): Group {
  const required = new Set(term.match(durations));
  const parts: Part[] = [];
  // “装好” also describes packing physical objects. Only interpret it as
  // installation when the same phrase explicitly mentions a startup failure.
  const qualifiers: string[][] = [];
  if (term.includes('装好') && startupFailures.some(word => term.includes(word))) {
    qualifiers.push(['装好', '安装', '装机']);
  }
  const vocabulary = qualifiers.length ? [...equivalents, ...qualifiers] : equivalents;
  for (const [run] of term.matchAll(token)) {
    if (!han.test(run)) {
      required.add(run);
      continue;
    }
    // A vague recollection can start with a conversational preface. Preserve
    // the action in a short follow-up question instead of requiring “也” and “发”.
    if (/^也?(?:可以|能)发了?吗$/u.test(run)) {
      const release = ['发布', '发版', '交付'];
      qualifiers.push(release);
      parts.push(segment('发布', [release]));
      continue;
    }
    const topic = run.replace(/^(?:好像|记得|听说)(?:有人(?:用|花)?)?/u, '')
      .replace(/[吗呢呀啊]+$/u, '')
      .replace(/做了(?:一?[个款套])?(?=\p{Script=Han}{2,}(?:软件|应用)$)/u, '了');
    for (const rest of topic.split(filler)) {
      if (!rest) continue;
      const part = segment(rest, vocabulary);
      // Only interchange the suffix when the subject is present. Duration
      // and generic terms alone cannot identify which product was built.
      const suffix = /(\p{Script=Han}{2})(?:软件|应用)$/u.exec(rest)?.[1];
      if (suffix) {
        // “做了旅行记账软件” names the whole product. Do not join a
        // mention of 记账 with an unrelated 软件 or 应用 in another field.
        const subject = topic.endsWith('了' + rest) ? rest.slice(0, -2) : suffix;
        const variants = [subject + '软件', subject + '应用'];
        qualifiers.push(variants);
        part.spans.push({ start: part.size - Array.from(subject).length - 2, end: part.size, variants });
      }
      if (part.spans.length) {
        parts.push(part);
        continue;
      }
      // Question words may separate a one-character subject from the verb.
      // Do not drop “猫” in “猫怎么喂养” and match a guide for another animal.
      const questionTail = parts.length && (run.endsWith('怎么' + rest) || run.endsWith('如何' + rest));
      if (!questionTail && (term === rest || !/^[在到从把用是有能要还了过前后去来转和与]$/u.test(rest))) required.add(rest);
    }
  }
  const size = parts.reduce((n, part) => n + part.size, 0);
  const limit = Math.min(parts[0]?.size ?? 0, Math.floor(size / 2), 8);
  const contextSize = unspaced && limit >= 3 ? limit : 0;
  const group = { parts, size, contextSize, required: [...required] };
  const clauses = [...necessary(group), ...conditions(term), ...qualifiers];
  // In (A OR B) AND (A OR B OR C), the second clause is redundant.
  // Avoid walking the same high-frequency FTS postings twice.
  const alternatives = clauses.filter((clause, i) => !clauses.some((other, j) =>
    (other.length < clause.length || (other.length === clause.length && j < i)) && other.every(word => clause.includes(word))));
  return { ...group, alternatives };
}

export function chinesePlan(terms: string[]) {
  const query = terms.join(' ');
  if (!han.test(query) || query.length > 96 || terms.length > 12 ||
      /[^\p{Script=Han}a-z0-9_+#./:，,。?？！!、；;()\s-]/u.test(query) || /#(?:doc|source)\//.test(query)) return;
  const parts = terms.flatMap(term => term.split(/(?<=.{2})的(?=.{2})/u));
  // An ASCII project name can run directly into a Chinese question.
  // Only split at a conversational lead-in, keeping names like K1项目 intact.
  const first = parts[0]!;
  const lead = first.match(token)?.[0];
  if (lead && /^[a-z]/.test(lead) && first.startsWith(lead)) {
    const rest = first.slice(lead.length);
    if (rest && rest.split(filler, 1)[0] === '') parts.splice(0, 1, lead, rest);
  }
  const groups = parts.map(term => parseGroup(term, parts.length === 1));
  if (!groups.some(group => group.size)) return;
  // A full first qualifier may come from one visible ancestor. Defer ALL
  // its constraints (including an ASCII code or operation) to the path
  // check. The remaining groups must still have a Chinese match locally.
  const prefix = groups.slice(1).some(group => group.size) ? parts[0] : undefined;
  const local = prefix ? groups.slice(1) : groups;
  const required = local.flatMap(group => group.required);
  const alternatives = local.flatMap(group => group.alternatives);
  if (groups.flatMap(group => group.alternatives.flat()).length > 128) return;
  return { groups, alternatives, required, prefix };
}

export type ChinesePlan = NonNullable<ReturnType<typeof chinesePlan>>;

function containsToken(fields: string[], term: string) {
  // An FTS substring can find 三天 inside 十三天, or numeric and unit
  // tokens far apart. Check the complete duration in one field.
  const duration = term.match(durations)?.includes(term);
  if (!duration && !/[a-z0-9]/.test(term)) return fields.some(field => field.includes(term));
  // Retain whole identifiers, including versions and language names. A URL
  // path boundary may delimit a code, but API2 and 2.4.10 cannot stand in for API and 2.4.1.
  const attached = /[a-z0-9_+#-]/;
  for (const field of fields) {
    for (let i = field.indexOf(term); i >= 0; i = field.indexOf(term, i + 1)) {
      const end = i + term.length;
      if (duration && (/[零〇一二两三四五六七八九十百千万0-9]/u.test(field.charAt(i - 1)) || field.charAt(end) === '半')) continue;
      if (attached.test(term[0]!) && attached.test(field.charAt(i - 1))) continue;
      if (attached.test(term.at(-1)!) && attached.test(field.charAt(end))) continue;
      if (field.charAt(i - 1) === '.' && /\d/.test(field.charAt(i - 2))) continue;
      if (field.charAt(end) === '.' && /\d/.test(field.charAt(end + 1))) continue;
      return true;
    }
  }
  return false;
}

export function approximateTerms(plan: ChinesePlan, local: string[], path?: DocumentRef[]) {
  const here = (term: string) => local.some(text => text.includes(term));
  const parents = path?.map(item => normalize(item.title)) ?? [];
  const above = (term: string) => parents.some(text => text.includes(term));
  const matches = new Set<string>();
  let total = 0;
  let covered = 0;
  let direct = 0;
  let localHan = 0;
  for (const group of plan.groups) {
    const start = covered;
    total += group.size;
    if (group === plan.groups[0] && plan.prefix && containsToken(parents, plan.prefix)) {
      covered += group.size;
      continue;
    }
    // Hybrid requests and compact page replays also need these FTS checks.
    if (group.alternatives.some(clause => !clause.some(here))) return;
    for (const term of group.required) {
      if (!containsToken(local, term)) return;
      matches.add(term);
    }
    if (!group.size) continue;
    for (const part of group.parts) {
      const hits = new Uint8Array(part.size);
      if (group.contextSize && part === group.parts[0] && parents.length) {
        const points = Array.from(part.text);
        for (let n = group.contextSize; n >= 3; n--) {
          if (above(points.slice(0, n).join(''))) { hits.fill(1, 0, n); break; }
        }
      }
      for (const span of part.spans) {
        const value = span.variants.find(here);
        if (value) {
          matches.add(value);
          hits.fill(2, span.start, span.end);
          if (span.variants.length === 1) direct++;
        }
      }
      // Never discard a whole leading qualifier just because the shared
      // child title is long enough to cover the rest of the question.
      if (part === group.parts[0] && group.contextSize && !hits.subarray(0, 3).some(Boolean)) return;
      for (const n of hits) {
        if (n) covered++;
        if (n === 2) localHan++;
      }
    }
    if ((covered - start) / group.size < coverage) return;
  }
  if (!localHan || (covered < total && covered < 4)) return;
  return { matches: [...matches], bonus: 10 * covered / total + Math.min(4, direct) };
}
