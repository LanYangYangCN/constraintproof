// index.mjs — 公开入口。任何 import 这个包的人先碰到这里。
//
// 铁律：门面不测，塌了也没人知道。导出一个不存在的符号会让整个包 import 即崩，
// 而所有单元测试仍然全绿（它们直接 import 子模块）。所以 test/index.test.mjs
// 会断言「导出名集合 == 这里约定的集合」+「每个导出都不是 undefined」+「走入口跑一次完整流程」。

export { tokenize, stripComments, lineCol, TOK } from './lexer.mjs';

export { parseDdl, findSoftDeleteColumns } from './ddl.mjs';

export {
  parseExpr, evalTri, rawValue, collectColumns, analyzeTruth, TRI, DEFAULT_DOMAIN,
} from './expr.mjs';

export {
  baseType, classifyType, isTextType, columnByName, uniqueColumnNames, uniqueCoversColumn,
  softDeleteValues, livePredicateVerdict, analyzeUnique, analyzeCheck, primaryKeyNullability,
} from './semantics.mjs';

export {
  RULES, RULE_BY_CODE, LAYERS, SEVERITIES, SEVERITY_ORDER, ruleCodes, rulesByLayer,
} from './rules.mjs';

export { buildCounterexample, serializeTable, fillRequired, insertSql } from './counterexample.mjs';

export {
  runCounterexample, runAll, sqliteAvailable, loadSqlite, classifySqliteError,
} from './verify.mjs';

export { audit, verifyOnly, sortFindings, computeExitCode, VERDICTS } from './analyze.mjs';

export {
  renderText, renderSummary, renderFinding, renderRules, renderExplain, renderParse, renderRepro,
  toJson, toSarif,
} from './report.mjs';

export { main, run } from './cli.mjs';
