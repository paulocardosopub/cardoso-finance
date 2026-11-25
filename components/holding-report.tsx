"use client";

import { useState } from "react";
import { Building2, Download, FileText, LockKeyhole, MapPin, Tag, X } from "lucide-react";
import { jsPDF } from "jspdf";
import autoTable from "jspdf-autotable";
import type { Building } from "@/types/domain";
import { buildingIsForSale } from "@/lib/building-order";
import { brl } from "@/lib/format";

export type HoldingReportOptions = {
  includeSignals: boolean;
  includeUnitDetails: boolean;
  includeTenantNames: boolean;
  includeIndividualRents: boolean;
};

export const defaultHoldingReportOptions: HoldingReportOptions = {
  includeSignals: true,
  includeUnitDetails: false,
  includeTenantNames: false,
  includeIndividualRents: false,
};

type HoldingUnit = {
  id: string;
  code: string;
  type: string;
  quantity: number;
  status: string;
  tenant: string;
  rent: number;
};

type HoldingProperty = {
  id: string;
  name: string;
  address: string;
  city: string;
  state: string;
  value: number;
  monthlyRevenue: number;
  totalUnits: number;
  occupiedUnits: number;
  vacantUnits: number;
  status: string;
  forSale: boolean;
  nearSale: boolean;
  attention: boolean;
  attentionNote: string;
  units: HoldingUnit[];
};

export type HoldingReportData = {
  month: string;
  monthLabel: string;
  properties: HoldingProperty[];
  totalValue: number;
  monthlyRevenue: number;
  totalUnits: number;
  occupiedUnits: number;
  occupancyRate: number;
  saleCount: number;
  signalCount: number;
};

type PdfDocument = jsPDF & { lastAutoTable?: { finalY: number } };

const unitStatusLabels: Record<string, string> = {
  alugado: "Alugada",
  venda_alugado: "Alugada e à venda",
  vago: "Vaga",
  manutencao: "Manutenção",
  servico: "Serviço",
  negociacao: "Negociação",
  venda: "À venda",
  vendido: "Vendida",
};

function monthLabel(month: string) {
  const label = new Intl.DateTimeFormat("pt-BR", { month: "long", year: "numeric" }).format(new Date(`${month}-01T12:00:00`));
  return label.charAt(0).toUpperCase() + label.slice(1);
}

function propertyAddress(building: Building) {
  return building.address?.trim() || [building.city, building.state].filter(Boolean).join(" - ") || "Localização não informada";
}

function propertySignals(property: Pick<HoldingProperty, "forSale" | "nearSale" | "attention">) {
  return [property.forSale ? "À venda" : "", property.nearSale ? "Próximo de vender" : "", property.attention ? "Atenção" : ""].filter(Boolean);
}

function statusIsOccupied(status: string) {
  return status === "alugado" || status === "venda_alugado";
}

function sortProperties(left: HoldingProperty, right: HoldingProperty) {
  return Number(right.forSale) - Number(left.forSale) || Number(right.nearSale) - Number(left.nearSale) || right.value - left.value || right.monthlyRevenue - left.monthlyRevenue || left.name.localeCompare(right.name, "pt-BR");
}

export function buildHoldingReport(buildings: Building[], month: string): HoldingReportData {
  const properties = buildings.filter((building) => building.status !== "vendido").map((building) => {
    const sourceUnits = building.unitsData ?? [];
    const units = sourceUnits.map((unit) => ({ id: unit.id, code: unit.code, type: unit.type, quantity: Math.max(1, unit.quantity ?? 1), status: unit.status, tenant: unit.tenantName || unit.tenant || "Inquilino não identificado", rent: Number(unit.rent || unit.lease?.currentRent || 0) }));
    const unitQuantity = units.reduce((total, unit) => total + unit.quantity, 0);
    const totalUnits = Math.max(Number(building.units || 0), unitQuantity);
    const occupiedFromUnits = units.reduce((total, unit) => total + (statusIsOccupied(unit.status) ? unit.quantity : 0), 0);
    const occupiedUnits = Math.min(totalUnits, Math.max(0, Number(building.occupied || occupiedFromUnits)));
    const monthlyRevenue = Number(building.revenue || units.reduce((total, unit) => total + (statusIsOccupied(unit.status) ? unit.rent * unit.quantity : 0), 0));
    return { id: building.id, name: building.name, address: propertyAddress(building), city: building.city, state: building.state, value: Number(building.value || 0), monthlyRevenue, totalUnits, occupiedUnits, vacantUnits: Math.max(0, totalUnits - occupiedUnits), status: building.status, forSale: buildingIsForSale(building), nearSale: Boolean(building.saleProximity), attention: Boolean(building.attention), attentionNote: building.attentionNote || "", units } satisfies HoldingProperty;
  }).sort(sortProperties);
  const totalValue = properties.reduce((total, property) => total + property.value, 0);
  const monthlyRevenue = properties.reduce((total, property) => total + property.monthlyRevenue, 0);
  const totalUnits = properties.reduce((total, property) => total + property.totalUnits, 0);
  const occupiedUnits = properties.reduce((total, property) => total + property.occupiedUnits, 0);
  const signalCount = properties.filter((property) => propertySignals(property).length > 0).length;
  return { month, monthLabel: monthLabel(month), properties, totalValue, monthlyRevenue, totalUnits, occupiedUnits, occupancyRate: totalUnits ? Math.round((occupiedUnits / totalUnits) * 100) : 0, saleCount: properties.filter((property) => property.forSale).length, signalCount };
}

function reportFileName(month: string) {
  const monthName = new Intl.DateTimeFormat("pt-BR", { month: "long" }).format(new Date(`${month}-01T12:00:00`));
  const normalizedMonth = monthName.charAt(0).toUpperCase() + monthName.slice(1);
  const safeMonth = normalizedMonth.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  return `Report_Holding_CardosoFinance_${safeMonth}${month.slice(2, 4)}.pdf`;
}

function pdfText(value: string) {
  return value.replace(/[·−—]/g, "-").replace(/…/g, "...");
}

export function downloadHoldingReportPdf(report: HoldingReportData, options: HoldingReportOptions) {
  const doc = new jsPDF({ unit: "mm", format: "a4" }) as PdfDocument;
  const margin = 14;
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const colors = {
    bg: [8, 14, 24] as [number, number, number],
    surface: [17, 27, 41] as [number, number, number],
    surfaceAlt: [24, 37, 54] as [number, number, number],
    line: [47, 64, 84] as [number, number, number],
    text: [239, 246, 250] as [number, number, number],
    muted: [151, 168, 188] as [number, number, number],
    green: [128, 226, 176] as [number, number, number],
    blue: [98, 182, 255] as [number, number, number],
    amber: [240, 190, 74] as [number, number, number],
    red: [255, 140, 140] as [number, number, number],
  };
  let cursor = 53;
  const setFill = (color: [number, number, number]) => doc.setFillColor(color[0], color[1], color[2]);
  const setStroke = (color: [number, number, number]) => doc.setDrawColor(color[0], color[1], color[2]);
  const setText = (color: [number, number, number]) => doc.setTextColor(color[0], color[1], color[2]);
  const drawBackground = () => { setFill(colors.bg); doc.rect(0, 0, pageWidth, pageHeight, "F"); };
  const drawHeader = (cover = false) => {
    if (cover) {
      setFill(colors.green); doc.roundedRect(margin, 14, 14, 14, 3, 3, "F"); doc.setFont("helvetica", "bold"); doc.setFontSize(8); setText(colors.bg); doc.text("CF", margin + 7, 22.8, { align: "center" });
      setText(colors.text); doc.setFontSize(20); doc.text("REPORT HOLDING", margin + 21, 20.5); setText(colors.green); doc.setFontSize(12); doc.text(pdfText(report.monthLabel), margin + 21, 27.5);
      setText(colors.muted); doc.setFont("helvetica", "normal"); doc.setFontSize(8); doc.text("Cardoso Finance - visão patrimonial e comercial", margin + 21, 35);
      setStroke(colors.line); doc.setLineWidth(.35); doc.line(margin, 43, pageWidth - margin, 43);
      return;
    }
    setFill(colors.green); doc.roundedRect(margin, 10, 10, 10, 2, 2, "F"); doc.setFont("helvetica", "bold"); doc.setFontSize(6.5); setText(colors.bg); doc.text("CF", margin + 5, 16.4, { align: "center" });
    setText(colors.text); doc.setFontSize(9); doc.text("CARDOSO FINANCE", margin + 14, 16.5); setText(colors.muted); doc.setFont("helvetica", "normal"); doc.setFontSize(8); doc.text(pdfText(report.monthLabel), pageWidth - margin, 16.5, { align: "right" });
  };
  const drawFooter = (pageNumber: number) => { setStroke(colors.line); doc.setLineWidth(.25); doc.line(margin, pageHeight - 14, pageWidth - margin, pageHeight - 14); setText(colors.muted); doc.setFont("helvetica", "normal"); doc.setFontSize(7); doc.text("Cardoso Finance - report holding", margin, pageHeight - 8); doc.text(`Página ${pageNumber}`, pageWidth - margin, pageHeight - 8, { align: "right" }); };
  const newPage = () => { doc.addPage(); drawBackground(); drawHeader(); cursor = 25; };
  const ensureSpace = (height: number) => { if (cursor + height > pageHeight - 20) newPage(); };
  const sectionTitle = (title: string, subtitle?: string) => { ensureSpace(subtitle ? 16 : 11); setFill(colors.green); doc.roundedRect(margin, cursor - 4, 3, subtitle ? 12 : 8, 1.2, 1.2, "F"); setText(colors.text); doc.setFont("helvetica", "bold"); doc.setFontSize(13); doc.text(pdfText(title), margin + 8, cursor + 2); if (subtitle) { setText(colors.muted); doc.setFont("helvetica", "normal"); doc.setFontSize(7.5); doc.text(pdfText(subtitle), margin + 8, cursor + 8); cursor += 17; } else cursor += 12; };
  const metricCard = (x: number, y: number, width: number, label: string, value: string, detail: string, color: [number, number, number]) => { setFill(colors.surface); setStroke(colors.line); doc.setLineWidth(.3); doc.roundedRect(x, y, width, 29, 3, 3, "FD"); setFill(color); doc.roundedRect(x, y, width, 2.2, 1.2, 1.2, "F"); setText(colors.muted); doc.setFont("helvetica", "normal"); doc.setFontSize(7); doc.text(pdfText(label), x + 6, y + 9); setText(colors.text); doc.setFont("helvetica", "bold"); doc.setFontSize(14); doc.text(pdfText(value), x + 6, y + 19); setText(colors.muted); doc.setFontSize(6.8); doc.text(pdfText(detail), x + 6, y + 25); };
  const table = (head: string[], body: string[][]) => { autoTable(doc, { startY: cursor, margin: { left: margin, right: margin, top: 24, bottom: 19 }, head: [head.map(pdfText)], body: body.map((row) => row.map(pdfText)), theme: "grid", styles: { font: "helvetica", fontSize: 7, cellPadding: 2.1, textColor: colors.text, fillColor: colors.surface, lineColor: colors.line, lineWidth: .2, overflow: "linebreak" }, headStyles: { fillColor: colors.surfaceAlt, textColor: colors.green, fontStyle: "bold" }, alternateRowStyles: { fillColor: [20, 32, 48] }, willDrawPage: (data) => { if (data.pageNumber > 1) { drawBackground(); drawHeader(); } } }); cursor = (doc.lastAutoTable?.finalY ?? cursor) + 6; };

  drawBackground(); drawHeader(true);
  sectionTitle("Resumo da holding", "Carteira patrimonial e comercial para análise de corretores");
  const cardGap = 4; const cardWidth = (pageWidth - margin * 2 - cardGap * 3) / 4;
  metricCard(margin, cursor, cardWidth, "PATRIMÔNIO", brl(report.totalValue), `${report.properties.length} imóveis`, colors.green);
  metricCard(margin + cardWidth + cardGap, cursor, cardWidth, "RENDA MENSAL", brl(report.monthlyRevenue), "Carteira atual", colors.blue);
  metricCard(margin + (cardWidth + cardGap) * 2, cursor, cardWidth, "UNIDADES", String(report.totalUnits), `${report.occupiedUnits} alugadas`, colors.amber);
  metricCard(margin + (cardWidth + cardGap) * 3, cursor, cardWidth, "OCUPAÇÃO", `${report.occupancyRate}%`, `${report.saleCount} à venda`, colors.green);
  cursor += 38;
  sectionTitle("Resumo dos imóveis", "Nome, localização, capacidade, renda mensal e patrimônio");
  table(["Imóvel", "Endereço", "Unid.", "Alugadas", "Renda mensal", "Patrimônio"], report.properties.map((property) => [property.name, property.address, String(property.totalUnits), String(property.occupiedUnits), brl(property.monthlyRevenue), brl(property.value)]));
  if (options.includeSignals) {
    ensureSpace(42 + Math.min(report.signalCount || 1, 5) * 8);
    sectionTitle("Destaques comerciais", "Imóveis com venda, proximidade de venda ou sinalização de atenção");
    const signalRows = report.properties.filter((property) => propertySignals(property).length).map((property) => [property.name, propertySignals(property).join(" / "), property.address, brl(property.value), `${property.occupiedUnits}/${property.totalUnits}`]);
    table(["Imóvel", "Sinalização", "Localização", "Patrimônio", "Ocupação"], signalRows.length ? signalRows : [["Nenhum destaque", "-", "-", "-", "-"]]);
  }
  if (options.includeUnitDetails) {
    ensureSpace(45);
    sectionTitle("Detalhamento das unidades", options.includeTenantNames || options.includeIndividualRents ? "Dados extras incluídos conforme seleção do gestor" : "Situação das unidades sem exposição de dados sensíveis");
    const unitRows = report.properties.flatMap((property) => property.units.map((unit) => [property.name, unit.code, unit.type, unit.quantity === 1 ? unitStatusLabels[unit.status] ?? unit.status : `${unitStatusLabels[unit.status] ?? unit.status} (${unit.quantity})`, ...(options.includeTenantNames ? [unit.tenant] : []), ...(options.includeIndividualRents ? [brl(unit.rent)] : [])]));
    const head = ["Imóvel", "Unidade", "Tipo", "Situação", ...(options.includeTenantNames ? ["Inquilino"] : []), ...(options.includeIndividualRents ? ["Aluguel"] : [])];
    table(head, unitRows.length ? unitRows : [["Nenhuma unidade", "-", "-", "-"]]);
  }
  for (let page = 1; page <= doc.getNumberOfPages(); page++) { doc.setPage(page); drawFooter(page); }
  doc.save(reportFileName(report.month));
}

export function HoldingReportDialog({ initialMonth, buildings, onClose }: { initialMonth: string; buildings: Building[]; onClose: () => void }) {
  const [month, setMonth] = useState(initialMonth);
  const [options, setOptions] = useState<HoldingReportOptions>({ ...defaultHoldingReportOptions });
  const [report, setReport] = useState<HoldingReportData | null>(null);
  const updateOption = (key: keyof HoldingReportOptions, value: boolean) => setOptions((current) => ({ ...current, [key]: value }));
  const generate = (download: boolean) => { const nextReport = buildHoldingReport(buildings, month); setReport(nextReport); if (download) window.setTimeout(() => downloadHoldingReportPdf(nextReport, options), 0); };
  if (report) return <HoldingReport report={report} options={options} onClose={onClose} onBack={() => setReport(null)} />;
  return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="report-request-modal holding-request-modal" role="dialog" aria-modal="true" aria-labelledby="holding-report-request-title">
      <div className="report-modal-heading"><div><div className="eyebrow"><Building2 size={13} /> Report Holding</div><h2 id="holding-report-request-title">Monte o report patrimonial</h2><p>Um relatório para análise de corretores, com foco nos imóveis e sem exposição de dados de inquilinos por padrão.</p></div><button type="button" className="icon-btn" onClick={onClose} aria-label="Fechar solicitação"><X size={18} /></button></div>
      <div className="report-request-form"><label htmlFor="holding-report-month">Mês de referência<input id="holding-report-month" type="month" value={month} onChange={(event) => setMonth(event.target.value)} /></label><div><span className="report-category-label">Conteúdo do report</span><div className="report-category-list"><label className="report-category-option"><input type="checkbox" checked readOnly /><span><strong>Resumo patrimonial e comercial</strong><small>Nome, endereço, unidades, ocupação, renda mensal e patrimônio de todos os imóveis.</small></span></label><label className="report-category-option"><input type="checkbox" checked={options.includeSignals} onChange={(event) => updateOption("includeSignals", event.target.checked)} /><span><strong>Destaques comerciais</strong><small>Imóveis à venda, próximos de vender ou com sinalização de atenção.</small></span></label><label className="report-category-option"><input type="checkbox" checked={options.includeUnitDetails} onChange={(event) => updateOption("includeUnitDetails", event.target.checked)} /><span><strong>Detalhar unidades</strong><small>Lista por unidade com situação e tipo, sem nomes ou valores individuais inicialmente.</small></span></label>{options.includeUnitDetails && <div className="holding-sensitive-options"><label className="report-category-option sensitive"><input type="checkbox" checked={options.includeTenantNames} onChange={(event) => updateOption("includeTenantNames", event.target.checked)} /><span><strong>Incluir nomes dos inquilinos</strong><small>Use somente quando o grupo de corretores precisar dessa informação.</small></span></label><label className="report-category-option sensitive"><input type="checkbox" checked={options.includeIndividualRents} onChange={(event) => updateOption("includeIndividualRents", event.target.checked)} /><span><strong>Incluir valores individuais de aluguel</strong><small>Adiciona o aluguel de cada unidade ao detalhamento.</small></span></label></div>}</div></div></div>
      <div className="report-modal-footer"><button type="button" className="button button-ghost" onClick={onClose}>Cancelar</button><div className="report-request-actions"><button type="button" className="button button-ghost" onClick={() => generate(false)} disabled={!month}><FileText size={14} /> Visualizar</button><button type="button" className="button button-primary" onClick={() => generate(true)} disabled={!month}><Download size={14} /> Baixar PDF</button></div></div>
    </section>
  </div>;
}

export function HoldingReport({ report, options, onClose, onBack }: { report: HoldingReportData; options: HoldingReportOptions; onClose: () => void; onBack?: () => void }) {
  return <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <section className="report-modal holding-report-modal" role="dialog" aria-modal="true" aria-labelledby="holding-report-title">
      <div className="report-modal-heading"><div><div className="eyebrow"><Building2 size={13} /> Report Holding</div><h2 id="holding-report-title">Visão patrimonial · {report.monthLabel}</h2><p>Resumo para análise comercial. Dados de inquilinos e valores individuais só aparecem quando selecionados.</p></div><button type="button" className="icon-btn" onClick={onClose} aria-label="Fechar report"><X size={18} /></button></div>
      <div className="holding-report-summary-grid"><HoldingMetric label="Patrimônio total" value={brl(report.totalValue)} detail={`${report.properties.length} imóveis`} tone="positive" /><HoldingMetric label="Renda mensal" value={brl(report.monthlyRevenue)} detail="Carteira atual" /><HoldingMetric label="Unidades" value={String(report.totalUnits)} detail={`${report.occupiedUnits} alugadas`} /><HoldingMetric label="Imóveis em destaque" value={String(report.signalCount)} detail={`${report.saleCount} à venda`} tone="warning" /></div>
      <section className="report-section holding-report-section"><div className="report-section-heading"><div><h3>Resumo dos imóveis</h3><p>Informações essenciais para avaliação da carteira.</p></div><span>{report.occupancyRate}% ocupação</span></div><div className="table-wrap"><table className="report-table holding-report-table"><thead><tr><th>Imóvel</th><th>Endereço</th><th>Unidades</th><th>Alugadas</th><th>Renda mensal</th><th>Patrimônio</th></tr></thead><tbody>{report.properties.map((property) => <tr key={property.id}><td><strong>{property.name}</strong>{propertySignals(property).length > 0 && <div className="holding-report-tags">{propertySignals(property).map((signal) => <span className={`holding-report-tag ${signal === "À venda" ? "sale" : signal === "Atenção" ? "attention" : "near-sale"}`} key={signal}>{signal}</span>)}</div>}</td><td>{property.address}</td><td>{property.totalUnits}</td><td>{property.occupiedUnits}</td><td className="positive"><strong>{brl(property.monthlyRevenue)}</strong></td><td><strong>{brl(property.value)}</strong></td></tr>)}</tbody></table></div></section>
      {options.includeSignals && <section className="report-section holding-report-section"><div className="report-section-heading"><div><h3>Destaques comerciais</h3><p>Imóveis que merecem atenção na conversa com corretores.</p></div><span className="positive">{report.signalCount} destaque{report.signalCount === 1 ? "" : "s"}</span></div>{report.signalCount ? <div className="holding-signal-grid">{report.properties.filter((property) => propertySignals(property).length > 0).map((property) => <div className="holding-signal-card" key={property.id}><div><strong>{property.name}</strong><small><MapPin size={11} /> {property.address}</small></div><div className="holding-report-tags">{propertySignals(property).map((signal) => <span className={`holding-report-tag ${signal === "À venda" ? "sale" : signal === "Atenção" ? "attention" : "near-sale"}`} key={signal}>{signal}</span>)}</div><div className="holding-signal-values"><span>{brl(property.value)} patrimônio</span><span>{property.occupiedUnits}/{property.totalUnits} alugadas</span></div>{property.attentionNote && <p>{property.attentionNote}</p>}</div>)}</div> : <div className="report-success"><Tag size={18} /><div><strong>Nenhum destaque comercial cadastrado</strong><p>A carteira não possui imóveis à venda, próximos de vender ou com atenção sinalizada.</p></div></div>}</section>}
      {options.includeUnitDetails && <section className="report-section holding-report-section"><div className="report-section-heading"><div><h3>Detalhamento das unidades</h3><p>{options.includeTenantNames || options.includeIndividualRents ? "Informações extras incluídas conforme a seleção." : "Situação das unidades sem exposição de dados sensíveis."}</p></div><span>{report.totalUnits} unidade{report.totalUnits === 1 ? "" : "s"}</span></div><div className="table-wrap"><table className="report-table holding-report-table"><thead><tr><th>Imóvel</th><th>Unidade</th><th>Tipo</th><th>Situação</th>{options.includeTenantNames && <th>Inquilino</th>}{options.includeIndividualRents && <th>Aluguel</th>}</tr></thead><tbody>{report.properties.flatMap((property) => property.units.map((unit) => <tr key={`${property.id}-${unit.id}`}><td>{property.name}</td><td><strong>{unit.code}</strong></td><td>{unit.type}</td><td><span className={`holding-unit-status ${statusIsOccupied(unit.status) ? "occupied" : "vacant"}`}>{unitStatusLabels[unit.status] ?? unit.status}</span></td>{options.includeTenantNames && <td>{unit.tenant}</td>}{options.includeIndividualRents && <td>{brl(unit.rent)}</td>}</tr>))}</tbody></table></div></section>}
      <div className="report-modal-footer"><span><LockKeyhole size={13} /> Report preparado para compartilhamento externo</span><div className="report-request-actions">{onBack && <button type="button" className="button button-ghost" onClick={onBack}>Voltar às opções</button>}<button type="button" className="button button-primary" onClick={() => downloadHoldingReportPdf(report, options)}><Download size={14} /> Baixar PDF</button><button type="button" className="button button-ghost" onClick={onClose}>Fechar</button></div></div>
    </section>
  </div>;
}

function HoldingMetric({ label, value, detail, tone }: { label: string; value: string; detail: string; tone?: "positive" | "warning" }) {
  return <div className="holding-report-metric"><div><span>{label}</span><Building2 size={14} /></div><strong className={tone ?? ""}>{value}</strong><small>{detail}</small></div>;
}
