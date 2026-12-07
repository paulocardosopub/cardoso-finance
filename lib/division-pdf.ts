import { jsPDF } from "jspdf";
import autoTable from "jspdf-autotable";
import { brl } from "@/lib/format";
import { divisionMembers, type DivisionAssignment, type DivisionMember, type DivisionMetrics, type DivisionUnit, type EqualizationTransfer } from "@/lib/division";

type PdfColor = [number, number, number];
type PdfDocument = jsPDF & { lastAutoTable?: { finalY: number } };

const colors = {
  bg: [8, 14, 24] as PdfColor,
  surface: [17, 27, 41] as PdfColor,
  surfaceAlt: [24, 37, 54] as PdfColor,
  line: [47, 64, 84] as PdfColor,
  text: [239, 246, 250] as PdfColor,
  muted: [151, 168, 188] as PdfColor,
  green: [128, 226, 176] as PdfColor,
  blue: [98, 182, 255] as PdfColor,
  amber: [240, 190, 74] as PdfColor,
  red: [255, 140, 140] as PdfColor,
  purple: [197, 156, 255] as PdfColor,
};

function pdfText(value: string) {
  return value.replace(/[·−—]/g, " - ").replace(/…/g, "...");
}

function fileName(value: string) {
  const normalized = value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "");
  return normalized || "Nova-Divisao";
}

function shortText(value: string, max = 34) {
  return value.length > max ? `${value.slice(0, max - 3)}...` : value;
}

function money(value: number | null | undefined) {
  return brl(Number(value ?? 0));
}

function signedMoney(value: number) {
  return `${value >= 0 ? "+" : "-"}${money(Math.abs(value))}`;
}

function assignmentName(assignment: DivisionAssignment, members: DivisionMember[]) {
  if (assignment === "shared") return "Compartilhado";
  return members.find((member) => member.id === assignment)?.name ?? "Pendente";
}

function groupedBuildingUnits(units: DivisionUnit[]) {
  return [...new Map(units.map((unit) => [unit.buildingId, units.filter((item) => item.buildingId === unit.buildingId)])).values()];
}

function allocationRows(units: DivisionUnit[], assignments: Record<string, DivisionAssignment>, members: DivisionMember[], divisionMode: "unit" | "building") {
  if (divisionMode === "building") {
    return groupedBuildingUnits(units).map((buildingUnits) => {
      const firstAssignment = assignments[buildingUnits[0]?.id] ?? null;
      const sameAssignment = buildingUnits.every((unit) => (assignments[unit.id] ?? null) === firstAssignment);
      const value = buildingUnits.find((unit) => unit.buildingValue != null)?.buildingValue ?? buildingUnits.reduce((sum, unit) => sum + (unit.value ?? 0), 0);
      return [
        assignmentName(sameAssignment ? firstAssignment : null, members),
        buildingUnits[0]?.buildingName ?? "Imóvel",
        String(buildingUnits.reduce((sum, unit) => sum + unit.quantity, 0)),
        money(value),
        money(buildingUnits.reduce((sum, unit) => sum + unit.rent, 0)),
      ];
    });
  }
  return units.map((unit) => [
    assignmentName(assignments[unit.id] ?? null, members),
    `${unit.buildingName} - ${unit.code}`,
    String(unit.quantity),
    money(unit.value),
    money(unit.rent),
  ]);
}

export function downloadDivisionPdf({ simulationName, metrics, members = divisionMembers, transfers, units, assignments, divisionMode }: { simulationName: string; metrics: DivisionMetrics; members?: DivisionMember[]; transfers: EqualizationTransfer[]; units: DivisionUnit[]; assignments: Record<string, DivisionAssignment>; divisionMode: "unit" | "building" }) {
  const doc = new jsPDF({ unit: "mm", format: "a4" }) as PdfDocument;
  const margin = 14;
  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  let cursor = 52;

  const setFill = (color: PdfColor) => doc.setFillColor(color[0], color[1], color[2]);
  const setStroke = (color: PdfColor) => doc.setDrawColor(color[0], color[1], color[2]);
  const setText = (color: PdfColor) => doc.setTextColor(color[0], color[1], color[2]);
  const drawBackground = () => { setFill(colors.bg); doc.rect(0, 0, pageWidth, pageHeight, "F"); };
  const drawHeader = (cover = false) => {
    if (cover) {
      setFill(colors.green); doc.roundedRect(margin, 14, 14, 14, 3, 3, "F");
      doc.setFont("helvetica", "bold"); doc.setFontSize(8); setText(colors.bg); doc.text("CF", margin + 7, 22.8, { align: "center" });
      setText(colors.text); doc.setFontSize(20); doc.text("DIVISÃO PATRIMONIAL", margin + 21, 20.5);
      setText(colors.green); doc.setFontSize(11); doc.text(pdfText(simulationName || "Nova divisão"), margin + 21, 27.5);
      setText(colors.muted); doc.setFont("helvetica", "normal"); doc.setFontSize(8); doc.text("Cardoso Finance - resumo visual para equalização entre membros", margin + 21, 35);
      setStroke(colors.line); doc.setLineWidth(.35); doc.line(margin, 43, pageWidth - margin, 43);
      return;
    }
    setFill(colors.green); doc.roundedRect(margin, 10, 10, 10, 2, 2, "F");
    doc.setFont("helvetica", "bold"); doc.setFontSize(6.5); setText(colors.bg); doc.text("CF", margin + 5, 16.4, { align: "center" });
    setText(colors.text); doc.setFontSize(9); doc.text("CARDOSO FINANCE", margin + 14, 16.5);
    setText(colors.muted); doc.setFont("helvetica", "normal"); doc.setFontSize(8); doc.text("Divisão patrimonial", pageWidth - margin, 16.5, { align: "right" });
  };
  const drawFooter = (pageNumber: number) => {
    setStroke(colors.line); doc.setLineWidth(.25); doc.line(margin, pageHeight - 14, pageWidth - margin, pageHeight - 14);
    setText(colors.muted); doc.setFont("helvetica", "normal"); doc.setFontSize(7);
    doc.text("Cardoso Finance - relatório de divisão", margin, pageHeight - 8);
    doc.text(`Página ${pageNumber}`, pageWidth - margin, pageHeight - 8, { align: "right" });
  };
  const newPage = () => { doc.addPage(); drawBackground(); drawHeader(); cursor = 26; };
  const ensureSpace = (height: number) => { if (cursor + height > pageHeight - 20) newPage(); };
  const sectionTitle = (title: string, subtitle?: string) => {
    ensureSpace(subtitle ? 16 : 11);
    setFill(colors.green); doc.roundedRect(margin, cursor - 4, 3, subtitle ? 12 : 8, 1.2, 1.2, "F");
    setText(colors.text); doc.setFont("helvetica", "bold"); doc.setFontSize(13); doc.text(pdfText(title), margin + 8, cursor + 2);
    if (subtitle) { setText(colors.muted); doc.setFont("helvetica", "normal"); doc.setFontSize(7.5); doc.text(pdfText(subtitle), margin + 8, cursor + 8); cursor += 17; }
    else cursor += 12;
  };
  const metricCard = (x: number, y: number, width: number, label: string, value: string, detail: string, color: PdfColor) => {
    setFill(colors.surface); setStroke(colors.line); doc.setLineWidth(.3); doc.roundedRect(x, y, width, 29, 3, 3, "FD");
    setFill(color); doc.roundedRect(x, y, width, 2.2, 1.2, 1.2, "F");
    setText(colors.muted); doc.setFont("helvetica", "normal"); doc.setFontSize(7); doc.text(pdfText(label), x + 6, y + 9);
    setText(colors.text); doc.setFont("helvetica", "bold"); doc.setFontSize(13); doc.text(pdfText(value), x + 6, y + 19);
    setText(colors.muted); doc.setFont("helvetica", "normal"); doc.setFontSize(6.5); doc.text(pdfText(detail), x + 6, y + 25);
  };
  const progressCard = (x: number, y: number, width: number, label: string, value: number | null, detail: string, color: PdfColor) => {
    const safeValue = value == null ? 0 : Math.min(100, Math.max(0, value));
    setFill(colors.surface); setStroke(colors.line); doc.roundedRect(x, y, width, 31, 3, 3, "FD");
    setText(colors.muted); doc.setFont("helvetica", "normal"); doc.setFontSize(7); doc.text(pdfText(label), x + 7, y + 9);
    setText(colors.text); doc.setFont("helvetica", "bold"); doc.setFontSize(15); doc.text(value == null ? "-" : `${safeValue.toFixed(0)}%`, x + 7, y + 19);
    setText(colors.muted); doc.setFont("helvetica", "normal"); doc.setFontSize(6.5); doc.text(pdfText(detail), x + 32, y + 18.5);
    setFill(colors.surfaceAlt); doc.roundedRect(x + 7, y + 24, width - 14, 3, 1.5, 1.5, "F");
    setFill(color); doc.roundedRect(x + 7, y + 24, Math.max(1, (width - 14) * safeValue / 100), 3, 1.5, 1.5, "F");
  };
  const table = (head: string[], body: string[][]) => {
    autoTable(doc, {
      startY: cursor,
      margin: { left: margin, right: margin, top: 24, bottom: 19 },
      head: [head.map(pdfText)],
      body: body.map((row) => row.map(pdfText)),
      theme: "grid",
      styles: { font: "helvetica", fontSize: 7, cellPadding: 2.2, textColor: colors.text, fillColor: colors.surface, lineColor: colors.line, lineWidth: .2, overflow: "linebreak" },
      headStyles: { fillColor: colors.surfaceAlt, textColor: colors.green, fontStyle: "bold" },
      alternateRowStyles: { fillColor: [20, 32, 48] },
      willDrawPage: (data) => { if (data.pageNumber > 1) { drawBackground(); drawHeader(); } },
    });
    cursor = (doc.lastAutoTable?.finalY ?? cursor) + 6;
  };
  const memberBars = () => {
    const cardGap = 4;
    const cardWidth = (pageWidth - margin * 2 - cardGap) / 2;
    const rowHeight = 11;
    const cardHeight = Math.max(45, 24 + metrics.members.length * rowHeight);
    ensureSpace(cardHeight + 5);
    const drawBars = (x: number, title: string, valueKey: "value" | "rent", target: number, color: PdfColor) => {
      setFill(colors.surface); setStroke(colors.line); doc.roundedRect(x, cursor, cardWidth, cardHeight, 3, 3, "FD");
      setText(colors.text); doc.setFont("helvetica", "bold"); doc.setFontSize(9); doc.text(title, x + 8, cursor + 10);
      setText(colors.muted); doc.setFont("helvetica", "normal"); doc.setFontSize(6.5); doc.text(`Meta: ${money(target)} por membro`, x + 8, cursor + 16);
      const maxValue = Math.max(1, ...metrics.members.map((member) => member[valueKey]));
      metrics.members.forEach((member, index) => {
        const y = cursor + 25 + index * rowHeight;
        const value = member[valueKey];
        const barWidth = cardWidth - 54;
        setText(colors.text); doc.setFont("helvetica", "normal"); doc.setFontSize(6.8); doc.text(pdfText(shortText(member.name, 18)), x + 8, y + 3.2);
        setFill(colors.surfaceAlt); doc.roundedRect(x + 42, y, barWidth, 4.5, 2, 2, "F");
        setFill(color); doc.roundedRect(x + 42, y, Math.max(1, barWidth * value / maxValue), 4.5, 2, 2, "F");
        setText(colors.text); doc.setFont("helvetica", "bold"); doc.setFontSize(6.5); doc.text(money(value), x + cardWidth - 7, y + 3.2, { align: "right" });
      });
    };
    drawBars(margin, "Patrimônio por membro", "value", metrics.memberTargetValue, colors.green);
    drawBars(margin + cardWidth + cardGap, "Renda mensal por membro", "rent", metrics.memberTargetRent, colors.blue);
    cursor += cardHeight + 9;
  };
  const equalization = () => {
    sectionTitle("Resumo para igualar", "Quem deve pagar para quem com base no patrimônio selecionado");
    if (!transfers.length) {
      setFill(colors.surface); setStroke(colors.green); doc.roundedRect(margin, cursor, pageWidth - margin * 2, 24, 3, 3, "FD");
      setText(colors.green); doc.setFont("helvetica", "bold"); doc.setFontSize(10); doc.text("Divisão já igualitária", margin + 9, cursor + 10);
      setText(colors.muted); doc.setFont("helvetica", "normal"); doc.setFontSize(7); doc.text("Nenhuma transferência patrimonial é necessária neste cenário.", margin + 9, cursor + 17);
      cursor += 31;
      return;
    }
    transfers.forEach((transfer) => {
      ensureSpace(22);
      const y = cursor;
      setFill(colors.surface); setStroke(colors.line); doc.roundedRect(margin, y, pageWidth - margin * 2, 19, 3, 3, "FD");
      setFill(colors.red); doc.roundedRect(margin, y, 2.5, 19, 1.2, 1.2, "F");
      setText(colors.text); doc.setFont("helvetica", "bold"); doc.setFontSize(9); doc.text(pdfText(`${transfer.fromName} deve pagar a ${transfer.toName}`), margin + 9, y + 8);
      setText(colors.muted); doc.setFont("helvetica", "normal"); doc.setFontSize(6.5); doc.text("Transferência sugerida para aproximar as participações da meta", margin + 9, y + 14);
      setText(colors.green); doc.setFont("helvetica", "bold"); doc.setFontSize(12); doc.text(money(transfer.amount), pageWidth - margin - 8, y + 11, { align: "right" });
      cursor += 24;
    });
    setText(colors.muted); doc.setFont("helvetica", "normal"); doc.setFontSize(6.5); doc.text("Os valores são uma orientação de equalização e não alteram os imóveis cadastrados.", margin, cursor);
    cursor += 9;
  };

  drawBackground(); drawHeader(true);
  sectionTitle("Resumo executivo", "Visão geral do escopo selecionado e do equilíbrio entre membros");
  const cardGap = 4;
  const cardWidth = (pageWidth - margin * 2 - cardGap * 3) / 4;
  metricCard(margin, cursor, cardWidth, "PATRIMÔNIO SELECIONADO", money(metrics.totalValue), `${units.length} unidades no escopo`, colors.green);
  metricCard(margin + cardWidth + cardGap, cursor, cardWidth, "DISTRIBUÍDO", money(metrics.distributedValue), `${metrics.distributedUnits} unidades atribuídas`, colors.blue);
  metricCard(margin + (cardWidth + cardGap) * 2, cursor, cardWidth, "PENDENTE", money(metrics.pendingValue), `${metrics.pendingUnits} unidades aguardando`, colors.amber);
  metricCard(margin + (cardWidth + cardGap) * 3, cursor, cardWidth, "RENDA MENSAL", money(metrics.totalRent), "Renda prevista do escopo", colors.purple);
  cursor += 37;
  const healthWidth = (pageWidth - margin * 2 - cardGap * 2) / 3;
  progressCard(margin, cursor, healthWidth, "EQUILÍBRIO PATRIMONIAL", metrics.propertyBalance, "Patrimônio", colors.green);
  progressCard(margin + healthWidth + cardGap, cursor, healthWidth, "EQUILÍBRIO DE RENDA", metrics.incomeBalance, "Renda mensal", colors.blue);
  progressCard(margin + (healthWidth + cardGap) * 2, cursor, healthWidth, "EQUILÍBRIO CONSOLIDADO", metrics.consolidatedBalance, "Média dos dois", colors.purple);
  cursor += 39;
  memberBars();
  equalization();

  sectionTitle("Totais por membro", "Valores individuais e diferenças em relação à meta");
  table(["Membro", "Patrimônio", "% total", "Dif. patrimônio", "Renda mensal", "Dif. renda"], metrics.members.map((member) => [member.name, money(member.value), `${member.share.toFixed(1)}%`, signedMoney(member.valueDifference), money(member.rent), signedMoney(member.rentDifference)]));

  sectionTitle("Distribuição incluída", `${divisionMode === "building" ? "Imóveis/prédios inteiros" : "Unidades individuais"} - ${units.length} unidades selecionadas`);
  const rows = allocationRows(units, assignments, members, divisionMode);
  table(["Destino", "Imóvel / unidade", "Unidades", "Patrimônio", "Renda mensal"], rows.length ? rows : [["Pendente", "Nenhum item selecionado", "0", money(0), money(0)]]);

  for (let page = 1; page <= doc.getNumberOfPages(); page++) { doc.setPage(page); drawFooter(page); }
  doc.save(`Report_CardosoFinance_Divisao_${fileName(simulationName)}.pdf`);
}
