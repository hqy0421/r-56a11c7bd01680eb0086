import { reviewPacket, shipmentManifest } from "./delivery.js";
import { REUSE_STATUS } from "./replacement.js";
import { latestEdition } from "../help/publication.js";
import { scopeLabel } from "../policy/scope.js";
import { deliveryChanges } from "../policy/investigation.js";
import {
  button, checkbox, choiceList, downloadJson, element, folded, group, heading, input,
  labeled, panel, stats, status, submitForm, table, text, token,
} from "../desk/elements.js";
import { issuesTable, scopeEditor } from "../desk/forms.js";

const REUSE_LABELS = Object.freeze({
  [REUSE_STATUS.CARRIED]: "沿用",
  [REUSE_STATUS.INCREASED]: "占用增加 · 只计差额",
  [REUSE_STATUS.DECREASED]: "占用减少 · 不抵新增",
  [REUSE_STATUS.NEW]: "新增去处 · 全额计入",
});

function reuseStatusCell(row) {
  return group("stack",
    status(REUSE_LABELS[row.status] ?? row.status, row.status === REUSE_STATUS.CARRIED),
    row.delta === null ? null : text("同去处变化 " + (row.delta > 0 ? "+" : "") + row.delta, "muted"),
  );
}

function replacementTable(replacement) {
  return table(
    ["封装去处", "前版占用", "本次占用", "核算结论", "计入本次新增", "沿用所据"],
    replacement.rows.map(row => [
      group("stack", element("strong", "", row.title), token(row.key)),
      row.previousUnits === null ? "—" : row.previousUnits,
      row.units,
      reuseStatusCell(row),
      row.addedUnits,
      row.basisSerial === null ? "—" : token("交付 " + row.basisSerial),
    ]),
    "没有换版占用明细",
  );
}

function replacementStats(replacement) {
  return stats([
    ["全包占用", replacement.fullUsed],
    ["沿用占用", replacement.carriedUsed],
    ["本次新增占用", replacement.addedUsed],
    ["额度 / 新增超额", replacement.budget + " / " + replacement.excess],
  ]);
}

function replacementNote(replacement) {
  if (replacement.reason === "scope-mismatch") {
    return text("前版交付 " + replacement.basisSerial + " 属于另一读者范围（" +
      scopeLabel(replacement.basisScope) + "），当前范围为 " + scopeLabel(replacement.scope) +
      "，不能作为本次沿用依据，按全包占用 " + replacement.fullUsed + " 判断额度。");
  }
  if (replacement.reason === "first-delivery") {
    return text("本编排单尚无同范围前版交付，本次按全包占用 " + replacement.fullUsed + " 判断额度。");
  }
  return text("同范围（" + scopeLabel(replacement.scope) +
    "）已有交付 " + replacement.basisSerial + "：实际去处与占用相同的资料沿用，即使签发来源已刷新；" +
    "同一去处占用增加只算增加部分，减少部分不抵其他资料新增占用。");
}

function replacementPanel(replacement) {
  if (!replacement) return null;
  if (!replacement.applicable) {
    return panel("换版占用核算", replacementNote(replacement), replacementStats(replacement));
  }
  return panel(
    "换版占用核算 · 沿用交付 " + replacement.basisSerial,
    replacementNote(replacement),
    replacementStats(replacement),
    replacementTable(replacement),
  );
}

function shipmentReplacementBlock(replacement) {
  if (!replacement) return null;
  return group("column",
    replacementNote(replacement),
    replacementStats(replacement),
    replacementTable(replacement),
  );
}

function planEditor(ui, plan) {
  const title = input(plan.title, { maxLength: 140, required: true });
  const budget = input(plan.budget, { type: "number", min: 1, max: 999, required: true });
  const scope = scopeEditor(plan.scope);
  const picks = ui.session.state.articles.map(article =>
    checkbox(article.title, plan.articles.includes(article.id), article.id));
  const articles = element("fieldset", "checks");
  articles.append(element("legend", "", "参与编排的文章"), ...picks.map(item => item.label));
  function save() {
    ui.run(() => {
      const selected = picks.filter(item => item.node.checked).map(item => item.node.value);
      const retained = plan.articles.filter(id => selected.includes(id));
      const appended = selected.filter(id => !retained.includes(id));
      return ui.session.revisePlan(plan.id, {
        title: title.value,
        budget: Number(budget.value),
        scope: scope.read(),
        articles: [...retained, ...appended],
      });
    });
  }
  return folded("编辑编排单", submitForm("保存编排", [
    labeled("资料包名称", title),
    labeled("可用额度", budget),
    ...scope.fields,
    articles,
  ], save));
}

function articleOrder(ui, plan) {
  const { state } = ui.session;
  const rows = plan.articles.map((id, index) => {
    const article = state.articles.find(row => row.id === id);
    const edition = latestEdition(state.editions, id);
    const move = step => ui.run(() => ui.session.moveArticle(plan.id, id, step));
    return [
      article.title,
      edition ? "签发 " + edition.issue : status("未签发", false),
      group("controls",
        button("提前", () => move(-1), { disabled: index === 0 }),
        button("推后", () => move(1), { disabled: index === plan.articles.length - 1 }),
      ),
    ];
  });
  return table(["文章", "当前来源", "编排顺序"], rows, "编排单未选择文章");
}

function allocationRows(items) {
  return table(
    ["封装目的地", "占用", "引用来源"],
    items.map(item => [
      group("stack", element("strong", "", item.title), token(item.key)),
      item.units,
      group("stack", ...item.origins.map(origin =>
        element("span", "", origin.label + " · " + origin.article + " / " + origin.issue))),
    ]),
    "没有可封装的目的地",
  );
}

function shipmentsPane(ui, plan) {
  const shipments = ui.session.state.shipments
    .filter(row => row.plan === plan.id)
    .sort((a, b) => b.serial - a.serial);
  const items = element("div", "stack");
  for (const [index, shipment] of shipments.entries()) {
    const changes = deliveryChanges(shipments[index + 1], shipment);
    const compare = table(
      ["目的地", "使用情况", "占用变化", "引用数变化"],
      changes.map(row => [token(row.key), row.kind, row.delta, row.originDelta]),
      "没有占用变动",
    );
    function download() {
      downloadJson(plan.id + "-" + shipment.serial + ".json", shipmentManifest(shipment));
    }
    const replacementCard = shipment.replacement
      ? folded("换版新占用与沿用所据（依据交付 " + shipment.replacement.basisSerial + "）",
          shipmentReplacementBlock(shipment.replacement))
      : null;
    items.append(folded(
      "交付 " + shipment.serial + " · " + shipment.title,
      text("封包时登记册 " + shipment.revision + " · " + scopeLabel(shipment.scope)),
      allocationRows(shipment.items),
      folded("与上一次交付比较", compare),
      ...(replacementCard ? [replacementCard] : []),
      button("下载这次交付的清单", download, { description: "封包时保存的完整历史清单，含全部去处与换版核算" }),
    ));
  }
  if (!shipments.length) items.append(text("尚未形成交付单。", "empty"));
  return panel("已封资料", items);
}

export function packetView(ui) {
  const { state, catalog } = ui.session;
  const plan = ui.selected("plan", state.plans);
  const records = state.plans.map(item => ({
    id: item.id,
    title: item.title,
    note: item.articles.length + " 篇文章 · 额度 " + item.budget,
  }));
  const list = choiceList(records, plan?.id, id => ui.choose("plan", id));
  if (!plan) return panel("资料编排", list);
  const review = reviewPacket(catalog, plan, state.editions, state.shipments);
  const allocation = review.allocation;
  const hasDelivery = state.shipments.some(row => row.plan === plan.id);
  const seal = button(hasDelivery ? "换版封包（按本次新增占用）" : "封装资料包",
    () => ui.run(() => ui.session.seal(plan.id)), {
      primary: true,
      id: "seal-packet",
      description: hasDelivery
        ? "已有同范围交付时，去处与占用相同的资料沿用，额度只判断本次实际新增占用"
        : "按当前正式版与登记册封装完整资料包",
    });
  const head = group("sheet-head",
    group("stack", heading(2, plan.title), text(scopeLabel(plan.scope))),
    status(review.sealable ? (hasDelivery ? "可换版封包" : "可封包") : "暂缓封包", review.sealable),
  );
  const summary = stats([
    ["封包额度", allocation.budget],
    ["全包占用", allocation.used],
    ["本次新增占用", review.replacement.addedUsed],
    ["引用数", allocation.references],
  ]);
  return group("split", list, group("column",
    head,
    summary,
    panel("封包审查",
      issuesTable(review.blockers, "范围和占用均可交付"),
      group("controls", seal),
      folded("可省引用处理", issuesTable(review.omitted, "没有省略的投放引用")),
    ),
    replacementPanel(review.replacement),
    panel("编排来源", articleOrder(ui, plan), planEditor(ui, plan)),
    panel("目的地占用（完整去处）", allocationRows(allocation.items)),
    shipmentsPane(ui, plan),
  ));
}
