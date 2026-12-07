"use client";

import { AlertTriangle, ArrowRightLeft, BarChart3, Check, CircleDollarSign, CircleHelp, Copy, Download, GripVertical, Layers3, LockKeyhole, Plus, RotateCcw, Save, Search, Scale, Trash2, UserRound, UsersRound, X } from "lucide-react";
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { Bar, BarChart, CartesianGrid, Cell, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { usePortfolio } from "@/components/portfolio-provider";
import IncomeDivisionPanel from "@/components/income-division-panel";
import { brl, compactBrl } from "@/lib/format";
import { createSupabaseBrowserClient } from "@/lib/supabase";
import { calculateDivision, calculateEqualization, createDefaultDivisionMembers, normalizeDivisionMembers, suggestDivision, type DivisionAssignment, type DivisionMember, type DivisionMemberId, type DivisionMetrics, type DivisionSuggestionPriorities, type DivisionUnit, type EqualizationTransfer } from "@/lib/division";
import { downloadDivisionPdf } from "@/lib/division-pdf";

type Simulation = { id: string; name: string; updatedAt: string; allocationMode: "unit" | "building"; members: DivisionMember[]; includedUnitIds: string[] };
type RawRow = Record<string, unknown>;
type Destination = DivisionMemberId | "shared";
type TransferContextValue = {
  open: (source: DivisionMemberId) => void;
  source: DivisionMemberId | null;
  target: DivisionMemberId | null;
  setTarget: (target: DivisionMemberId) => void;
  cancel: () => void;
  confirm: () => void;
  sourceUnitCount: number;
  targetUnitCount: number;
};
const TransferContext = createContext<TransferContextValue | null>(null);

const statusLabels: Record<string, string> = {
  rented: "Alugado",
  vacant: "Desocupado",
  maintenance: "Manutenção",
  service: "Serviço",
  negotiation: "Negociação",
  for_sale: "À venda",
  sold: "Vendido",
};

function canManageDivision(role: string) {
  return role === "owner" || role === "admin" || role === "manager";
}

function isOccupied(status: string) {
  return status === "rented" || status === "for_sale";
}

function buildingDivisionState(units: DivisionUnit[], assignments: Record<string, DivisionAssignment>) {
  if (units.every((unit) => !assignments[unit.id])) return "available";
  if (units.every((unit) => assignments[unit.id] === "shared")) return "shared";
  return "distributed";
}

function valueLabel(value: number | null) {
  return value == null ? "Valor pendente" : brl(value);
}

function assignmentLabel(assignment: DivisionAssignment, members: DivisionMember[]) {
  if (assignment === "shared") return "Compartilhado";
  return members.find((member) => member.id === assignment)?.name ?? "Disponível";
}

function scoreLabel(value: number | null) {
  return value == null ? "—" : `${value.toFixed(0)}%`;
}

function scoreTone(value: number | null) {
  if (value == null) return "neutral";
  if (value >= 85) return "good";
  if (value >= 65) return "attention";
  return "danger";
}

function chartTooltip({ active, payload, label }: { active?: boolean; payload?: Array<{ payload?: { amount?: number; share?: number; rent?: number } }>; label?: string }) {
  if (!active || !payload?.length) return null;
  const item = payload[0]?.payload;
  return <div className="division-chart-tooltip"><strong>{label}</strong><span>{item?.share?.toFixed(1)}% do total</span><small>{brl(item?.amount ?? item?.rent ?? 0)}</small></div>;
}

function positiveNumber(value: unknown) {
  const numeric = value == null ? null : Number(value);
  return numeric != null && Number.isFinite(numeric) && numeric > 0 ? numeric : null;
}

function buildingValueOf(units: DivisionUnit[]) {
  const sourceValue = units.find((unit) => unit.buildingValue != null)?.buildingValue ?? null;
  return sourceValue ?? units.reduce((sum, unit) => sum + (unit.value ?? 0), 0);
}

function mapDivisionUnits(assets: RawRow[], buildings: RawRow[], sourceUnits: RawRow[], leases: RawRow[]) {
  const assetById = new Map(assets.map((asset) => [String(asset.id), asset]));
  const leasesByUnit = new Map<string, RawRow>();
  const leasePriority: Record<string, number> = { active: 0, ending: 1, draft: 2 };
  for (const lease of leases) {
    const unitId = lease.unit_id ? String(lease.unit_id) : "";
    if (!unitId) continue;
    const previous = leasesByUnit.get(unitId);
    if (!previous || (leasePriority[String(lease.status)] ?? 99) < (leasePriority[String(previous.status)] ?? 99)) leasesByUnit.set(unitId, lease);
  }
  const activeBuildings = new Map<string, { name: string; value: number | null }>();
  for (const building of buildings) {
    if (String(building.status) === "sold") continue;
    const asset = assetById.get(String(building.asset_id ?? ""));
    activeBuildings.set(String(building.id), {
      name: String(asset?.name ?? "Prédio"),
      value: positiveNumber(building.current_value) ?? positiveNumber(asset?.current_value),
    });
  }
  const mappedUnits = sourceUnits.filter((unit) => activeBuildings.has(String(unit.building_id)) && String(unit.status) !== "sold").map((unit): DivisionUnit => {
    const building = activeBuildings.get(String(unit.building_id))!;
    const lease = leasesByUnit.get(String(unit.id));
    const individualValue = positiveNumber(unit.estimated_value);
    const rent = lease?.current_rent ?? unit.potential_rent;
    return {
      id: String(unit.id), buildingId: String(unit.building_id), buildingName: building.name, buildingValue: building.value,
      code: String(unit.code ?? "Unidade"), type: String(unit.unit_type ?? "Unidade"), value: individualValue,
      rent: Math.max(0, Number(rent ?? 0)), status: String(unit.status ?? "vacant"), quantity: Math.max(1, Number(unit.quantity ?? 1)),
    };
  });
  const unitsByBuilding = new Map<string, DivisionUnit[]>();
  for (const unit of mappedUnits) unitsByBuilding.set(unit.buildingId, [...(unitsByBuilding.get(unit.buildingId) ?? []), unit]);
  for (const buildingUnits of unitsByBuilding.values()) {
    const currentBuildingValue = buildingUnits[0]?.buildingValue ?? null;
    if (currentBuildingValue == null) continue;
    const totalIndividualValue = buildingUnits.reduce((sum, unit) => sum + (unit.value ?? 0), 0);
    const hasCompleteIndividualValues = buildingUnits.every((unit) => (unit.value ?? 0) > 0);
    const totalQuantity = buildingUnits.reduce((sum, unit) => sum + unit.quantity, 0);
    for (const unit of buildingUnits) {
      const weight = hasCompleteIndividualValues && totalIndividualValue > 0 ? (unit.value ?? 0) / totalIndividualValue : unit.quantity / totalQuantity;
      unit.value = currentBuildingValue * weight;
    }
  }
  return mappedUnits;
}

function calculationModel(units: DivisionUnit[], assignments: Record<string, DivisionAssignment>, mode: "unit" | "building") {
  if (mode === "unit") return { units, assignments };
  const grouped = new Map<string, DivisionUnit[]>();
  for (const unit of units) grouped.set(unit.buildingId, [...(grouped.get(unit.buildingId) ?? []), unit]);
  const calculationUnits: DivisionUnit[] = [];
  const calculationAssignments: Record<string, DivisionAssignment> = {};
  for (const [buildingId, buildingUnits] of grouped) {
    const id = `building:${buildingId}`;
    const firstAssignment = assignments[buildingUnits[0]?.id] ?? null;
    const sameAssignment = buildingUnits.every((unit) => (assignments[unit.id] ?? null) === firstAssignment);
    const value = buildingValueOf(buildingUnits);
    calculationUnits.push({
      id, buildingId, buildingName: buildingUnits[0]?.buildingName ?? "Prédio", buildingValue: value,
      code: buildingUnits[0]?.buildingName ?? "Prédio", type: "Imóvel", value: value || null,
      rent: buildingUnits.reduce((sum, unit) => sum + unit.rent, 0), status: buildingUnits[0]?.status ?? "vacant",
      quantity: buildingUnits.reduce((sum, unit) => sum + unit.quantity, 0),
    });
    calculationAssignments[id] = sameAssignment ? firstAssignment : null;
  }
  return { units: calculationUnits, assignments: calculationAssignments };
}

function expandCalculationAssignments(units: DivisionUnit[], assignments: Record<string, DivisionAssignment>, mode: "unit" | "building") {
  if (mode === "unit") return assignments;
  return Object.fromEntries(units.map((unit) => [unit.id, assignments[`building:${unit.buildingId}`] ?? null]));
}

export default function DivisaoPage() {
  const { organizationId, role, loading } = usePortfolio();
  const authorized = canManageDivision(role);
  const memberView = role === "viewer";
  const canViewDivision = authorized || memberView;
  const [divisionTab, setDivisionTab] = useState<"income" | "property">("income");
  const [units, setUnits] = useState<DivisionUnit[]>([]);
  const [simulations, setSimulations] = useState<Simulation[]>([]);
  const [selectedSimulationId, setSelectedSimulationId] = useState<string | null>(null);
  const [simulationName, setSimulationName] = useState("Nova divisão");
  const [memberConfig, setMemberConfig] = useState<DivisionMember[]>(() => createDefaultDivisionMembers(4));
  const [publishedSharedUnitIds, setPublishedSharedUnitIds] = useState<string[]>([]);
  const [includedUnitIds, setIncludedUnitIds] = useState<string[]>([]);
  const [assignments, setAssignments] = useState<Record<string, DivisionAssignment>>({});
  const [selectedInventoryId, setSelectedInventoryId] = useState<string | null>(null);
  const [draggingUnitIds, setDraggingUnitIds] = useState<string[]>([]);
  const [divisionMode, setDivisionMode] = useState<"unit" | "building">("unit");
  const [buildingFilter, setBuildingFilter] = useState("all");
  const [typeFilter, setTypeFilter] = useState("all");
  const [occupancyFilter, setOccupancyFilter] = useState("all");
  const [divisionFilter, setDivisionFilter] = useState("available");
  const [query, setQuery] = useState("");
  const [keepShared, setKeepShared] = useState(true);
  const [suggestedAssignments, setSuggestedAssignments] = useState<Record<string, DivisionAssignment> | null>(null);
  const [suggestionMode, setSuggestionMode] = useState<"unit" | "building">("unit");
  const [suggestionPriorities, setSuggestionPriorities] = useState<DivisionSuggestionPriorities>({ value: true, rent: true });
  const [transferSource, setTransferSource] = useState<DivisionMemberId | null>(null);
  const [transferTarget, setTransferTarget] = useState<DivisionMemberId | null>(null);
  const [loadingData, setLoadingData] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savingShared, setSavingShared] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [staleItems, setStaleItems] = useState(0);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const fetchSourceData = useCallback(async () => {
    if (!organizationId) throw new Error("Holding não selecionada.");
    const supabase = createSupabaseBrowserClient();
    if (!supabase) throw new Error("O ambiente do banco de dados não está configurado.");
    const [assetsResult, buildingsResult, unitsResult, leasesResult] = await Promise.all([
      supabase.from("assets").select("id, name, current_value").eq("organization_id", organizationId),
      supabase.from("buildings").select("id, asset_id, current_value, status").eq("organization_id", organizationId),
      supabase.from("property_units").select("id, building_id, code, unit_type, estimated_value, potential_rent, status, quantity").eq("organization_id", organizationId).order("code"),
      supabase.from("leases").select("unit_id, current_rent, status").eq("organization_id", organizationId).in("status", ["active", "ending", "draft"]),
    ]);
    const firstError = [assetsResult, buildingsResult, unitsResult, leasesResult].find((result) => result.error)?.error;
    if (firstError) throw new Error(firstError.message);
    return {
      supabase,
      units: mapDivisionUnits(
        (assetsResult.data ?? []) as RawRow[],
        (buildingsResult.data ?? []) as RawRow[],
        (unitsResult.data ?? []) as RawRow[],
        (leasesResult.data ?? []) as RawRow[],
      ),
      sharedUnitIds: [] as string[],
    };
  }, [organizationId]);

  useEffect(() => {
    if (!organizationId || !canViewDivision) return;
    let active = true;
    async function load() {
      setLoadingData(true); setError("");
      try {
        const source = await fetchSourceData();
        const sharedResult = await source.supabase.from("division_member_shared_items").select("unit_id").eq("organization_id", organizationId);
        if (sharedResult.error) throw new Error(sharedResult.error.message.includes("division_member_shared_items") ? "A publicação do patrimônio compartilhado ainda não foi ativada no banco de dados." : sharedResult.error.message);
        let simulationRows: RawRow[] = [];
        let simulationError = "";
        if (authorized) {
          const simulationsResult = await source.supabase.from("division_simulations").select("id, name, allocation_mode, member_config, included_unit_ids, updated_at").eq("organization_id", organizationId).order("updated_at", { ascending: false });
          if (simulationsResult.error && simulationsResult.error.message.includes("included_unit_ids")) {
            const legacyResult = await source.supabase.from("division_simulations").select("id, name, allocation_mode, member_config, updated_at").eq("organization_id", organizationId).order("updated_at", { ascending: false });
            simulationRows = (legacyResult.data ?? []) as RawRow[];
            simulationError = legacyResult.error?.message ?? "";
          } else {
            simulationRows = (simulationsResult.data ?? []) as RawRow[];
            simulationError = simulationsResult.error?.message ?? "";
          }
        }
        if (simulationError) throw new Error(simulationError.includes("division_simulations") ? "A estrutura de simulações ainda não foi ativada no banco de dados." : simulationError);
        const mappedUnits = source.units;
        const mappedSimulations = simulationRows.map((simulation) => ({ id: String(simulation.id), name: String(simulation.name ?? "Divisão"), updatedAt: String(simulation.updated_at ?? ""), allocationMode: simulation.allocation_mode === "building" ? "building" as const : "unit" as const, members: normalizeDivisionMembers(simulation.member_config), includedUnitIds: Array.isArray(simulation.included_unit_ids) ? simulation.included_unit_ids.map(String).filter((unitId) => mappedUnits.some((unit) => unit.id === unitId)) : mappedUnits.map((unit) => unit.id) }));
        const nextSharedIds = ((sharedResult.data ?? []) as RawRow[]).map((row) => String(row.unit_id)).filter(Boolean);
      if (!active) return;
      const initialIncludedIds = [...new Set([...mappedUnits.map((unit) => unit.id), ...nextSharedIds.filter((unitId) => mappedUnits.some((unit) => unit.id === unitId))])];
      setUnits(mappedUnits); setSimulations(mappedSimulations); setPublishedSharedUnitIds(nextSharedIds); setIncludedUnitIds(initialIncludedIds); setSelectedSimulationId(null); setSimulationName(memberView ? "Sugestão de divisão" : "Nova divisão"); setMemberConfig(createDefaultDivisionMembers(4)); setDivisionMode(memberView ? "building" : "unit"); setAssignments(memberView ? Object.fromEntries(nextSharedIds.map((unitId) => [unitId, "shared" as const])) : {}); setStaleItems(0); setDirty(false); setLoadingData(false);
      } catch (loadError) {
        if (!active) return;
        setLoadingData(false);
        setError(loadError instanceof Error ? loadError.message : "Não foi possível carregar os dados da divisão.");
      }
    }
    void load();
    return () => { active = false; };
  }, [authorized, canViewDivision, fetchSourceData, memberView, organizationId]);

  useEffect(() => {
    if (!organizationId || !canViewDivision) return;
    let active = true;
    let lastRefresh = 0;
    const refreshSources = () => {
      const now = Date.now();
      if (now - lastRefresh < 1000) return;
      lastRefresh = now;
      void fetchSourceData().then(async ({ units: nextUnits, supabase }) => {
        if (!active) return;
        const sharedResult = await supabase.from("division_member_shared_items").select("unit_id").eq("organization_id", organizationId);
        const nextSharedIds = sharedResult.error ? publishedSharedUnitIds : ((sharedResult.data ?? []) as RawRow[]).map((row) => String(row.unit_id)).filter(Boolean);
        const validUnitIds = new Set(nextUnits.map((unit) => unit.id));
        setUnits(nextUnits);
        setPublishedSharedUnitIds(nextSharedIds);
        setIncludedUnitIds((current) => [...new Set([...current.filter((unitId) => validUnitIds.has(unitId)), ...(memberView ? nextSharedIds.filter((unitId) => validUnitIds.has(unitId)) : [])])]);
        setAssignments((current) => {
          const next = Object.fromEntries(Object.entries(current).filter(([unitId]) => validUnitIds.has(unitId))) as Record<string, DivisionAssignment>;
          if (memberView) {
            for (const unitId of nextSharedIds) if (validUnitIds.has(unitId)) next[unitId] = "shared";
            for (const unitId of validUnitIds) if (next[unitId] === "shared" && !nextSharedIds.includes(unitId)) delete next[unitId];
          }
          return next;
        });
      }).catch((refreshError) => {
        if (active) setError(refreshError instanceof Error ? refreshError.message : "Não foi possível atualizar os dados da divisão.");
      });
    };
    const onFocus = () => refreshSources();
    const onVisibilityChange = () => { if (document.visibilityState === "visible") refreshSources(); };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibilityChange);
    const supabase = createSupabaseBrowserClient();
    const channel = supabase?.channel(`division-source-${organizationId}`);
    if (channel) {
      for (const table of ["assets", "buildings", "property_units", "leases", "division_member_shared_items"]) {
        channel.on("postgres_changes", { event: "*", schema: "public", table, filter: `organization_id=eq.${organizationId}` }, refreshSources);
      }
      channel.subscribe();
    }
    return () => {
      active = false;
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (channel) void supabase?.removeChannel(channel);
    };
  }, [canViewDivision, fetchSourceData, memberView, organizationId, publishedSharedUnitIds]);

  const includedSet = useMemo(() => new Set(includedUnitIds), [includedUnitIds]);
  const selectedUnits = useMemo(() => units.filter((unit) => includedSet.has(unit.id)), [includedSet, units]);
  const currentCalculation = useMemo(() => calculationModel(selectedUnits, assignments, divisionMode), [assignments, divisionMode, selectedUnits]);
  const metrics = useMemo(() => calculateDivision(currentCalculation.units, currentCalculation.assignments, memberConfig), [currentCalculation, memberConfig]);
  const equalizationTransfers = useMemo(() => calculateEqualization(metrics), [metrics]);
  const buildingOptions = useMemo(() => [...new Map(units.map((unit) => [unit.buildingId, unit.buildingName])).entries()], [units]);
  const typeOptions = useMemo(() => [...new Set(selectedUnits.map((unit) => unit.type))].sort((left, right) => left.localeCompare(right)), [selectedUnits]);
  const scopeVisibleUnits = useMemo(() => units.filter((unit) => {
    const textMatches = `${unit.buildingName} ${unit.code} ${unit.type}`.toLowerCase().includes(query.toLowerCase());
    const buildingMatches = buildingFilter === "all" || unit.buildingId === buildingFilter;
    const typeMatches = typeFilter === "all" || unit.type === typeFilter;
    const occupancyMatches = occupancyFilter === "all" || (occupancyFilter === "occupied" ? isOccupied(unit.status) : !isOccupied(unit.status));
    return textMatches && buildingMatches && typeMatches && occupancyMatches;
  }), [buildingFilter, occupancyFilter, query, typeFilter, units]);
  const scopeVisibleBuildings = useMemo(() => {
    const buildingIds = new Set(scopeVisibleUnits.map((unit) => unit.buildingId));
    const grouped = new Map<string, DivisionUnit[]>();
    for (const unit of units) {
      if (!buildingIds.has(unit.buildingId)) continue;
      grouped.set(unit.buildingId, [...(grouped.get(unit.buildingId) ?? []), unit]);
    }
    return [...grouped.entries()].map(([buildingId, buildingUnits]) => ({ buildingId, name: buildingUnits[0]?.buildingName ?? "Prédio", units: buildingUnits }));
  }, [scopeVisibleUnits, units]);
  const visibleUnits = useMemo(() => selectedUnits.filter((unit) => {
    const assignment = assignments[unit.id] ?? null;
    const textMatches = `${unit.buildingName} ${unit.code} ${unit.type}`.toLowerCase().includes(query.toLowerCase());
    const buildingMatches = buildingFilter === "all" || unit.buildingId === buildingFilter;
    const typeMatches = typeFilter === "all" || unit.type === typeFilter;
    const occupancyMatches = occupancyFilter === "all" || (occupancyFilter === "occupied" ? isOccupied(unit.status) : !isOccupied(unit.status));
    const divisionMatches = divisionFilter === "all" || (divisionFilter === "available" ? !assignment : divisionFilter === "shared" ? assignment === "shared" : Boolean(assignment) && assignment !== "shared");
    return textMatches && buildingMatches && typeMatches && occupancyMatches && divisionMatches;
  }), [assignments, buildingFilter, divisionFilter, occupancyFilter, query, selectedUnits, typeFilter]);
  const visibleBuildings = useMemo(() => {
    const candidateBuildingIds = new Set(selectedUnits.filter((unit) => {
      const textMatches = `${unit.buildingName} ${unit.code} ${unit.type}`.toLowerCase().includes(query.toLowerCase());
      const buildingMatches = buildingFilter === "all" || unit.buildingId === buildingFilter;
      const typeMatches = typeFilter === "all" || unit.type === typeFilter;
      const occupancyMatches = occupancyFilter === "all" || (occupancyFilter === "occupied" ? isOccupied(unit.status) : !isOccupied(unit.status));
      return textMatches && buildingMatches && typeMatches && occupancyMatches;
    }).map((unit) => unit.buildingId));
    const grouped = new Map<string, DivisionUnit[]>();
    for (const unit of selectedUnits) {
      if (!candidateBuildingIds.has(unit.buildingId)) continue;
      const current = grouped.get(unit.buildingId) ?? [];
      current.push(unit); grouped.set(unit.buildingId, current);
    }
    return [...grouped.entries()].map(([buildingId, buildingUnits]) => ({ buildingId, name: buildingUnits[0]?.buildingName ?? "Prédio", units: buildingUnits })).filter(({ units: buildingUnits }) => {
      const state = buildingDivisionState(buildingUnits, assignments);
      return divisionFilter === "all" || (divisionFilter === "available" ? state === "available" : divisionFilter === "shared" ? state === "shared" : state === "distributed");
    });
  }, [assignments, buildingFilter, divisionFilter, occupancyFilter, query, selectedUnits, typeFilter]);
  const selectedUnitIds = useMemo(() => {
    if (!selectedInventoryId) return [];
    return divisionMode === "building" ? selectedUnits.filter((unit) => unit.buildingId === selectedInventoryId).map((unit) => unit.id) : [selectedInventoryId];
  }, [divisionMode, selectedInventoryId, selectedUnits]);
  const assignedByDestination = useMemo(() => {
    const result = Object.fromEntries([...memberConfig.map((member) => [member.id, [] as DivisionUnit[]]), ["shared", [] as DivisionUnit[]]]) as Record<Destination, DivisionUnit[]>;
    for (const unit of selectedUnits) { const assignment = assignments[unit.id]; if (assignment && result[assignment]) result[assignment].push(unit); }
    return result;
  }, [assignments, memberConfig, selectedUnits]);

  function updateIncludedUnitIds(unitIds: string[], include: boolean) {
    const validIds = unitIds.filter((unitId) => units.some((unit) => unit.id === unitId));
    if (!validIds.length) return;
    if (!include && memberView && validIds.some((unitId) => publishedSharedUnitIds.includes(unitId))) {
      setMessage("Os imóveis compartilhados pelo gestor permanecem fixos e não podem ser retirados da sugestão.");
      return;
    }
    setIncludedUnitIds((current) => include ? [...new Set([...current, ...validIds])] : current.filter((unitId) => !validIds.includes(unitId)));
    if (!include) {
      setAssignments((current) => Object.fromEntries(Object.entries(current).filter(([unitId]) => !validIds.includes(unitId))));
      setSelectedInventoryId(null);
    }
    setDirty(true);
    setMessage(include ? `${validIds.length} item(ns) incluído(s) no escopo da divisão.` : `${validIds.length} item(ns) retirado(s) do escopo da divisão.`);
  }

  function toggleScopeBuilding(buildingId: string) {
    const buildingUnits = units.filter((unit) => unit.buildingId === buildingId);
    const allIncluded = buildingUnits.length > 0 && buildingUnits.every((unit) => includedSet.has(unit.id));
    updateIncludedUnitIds(buildingUnits.map((unit) => unit.id), !allIncluded);
  }

  function selectAllScope() {
    setIncludedUnitIds([...new Set([...units.map((unit) => unit.id), ...publishedSharedUnitIds.filter((unitId) => units.some((unit) => unit.id === unitId))])]);
    setDirty(true); setSelectedInventoryId(null); setMessage("Todos os imóveis cadastrados foram incluídos no escopo da divisão.");
  }

  function clearScope() {
    const fixedIds = memberView ? publishedSharedUnitIds : [];
    setIncludedUnitIds(units.map((unit) => unit.id).filter((unitId) => fixedIds.includes(unitId)));
    setAssignments((current) => Object.fromEntries(Object.entries(current).filter(([unitId]) => fixedIds.includes(unitId))));
    setDirty(true); setSelectedInventoryId(null); setMessage(memberView ? "A seleção foi limpa, mantendo o patrimônio compartilhado fixo." : "Nenhum imóvel está selecionado para esta divisão.");
  }

  function changeDivisionMode(mode: "unit" | "building") {
    if (mode === divisionMode) return;
    if (mode === "building") {
      const selectedBuildingIds = new Set(units.filter((unit) => includedSet.has(unit.id)).map((unit) => unit.buildingId));
      setIncludedUnitIds((current) => [...new Set([...current, ...units.filter((unit) => selectedBuildingIds.has(unit.buildingId)).map((unit) => unit.id)])]);
    }
    setDivisionMode(mode); setSelectedInventoryId(null); setDirty(true); setMessage(mode === "building" ? "Modo de imóveis/prédios inteiros selecionado. Os imóveis parcialmente selecionados foram completados." : "Modo de unidades individuais selecionado.");
  }

  const propertyChart = metrics.members.map((member) => ({ name: member.name, share: member.share, amount: member.value, color: member.color }));
  const incomeChart = metrics.members.map((member) => ({ name: member.name, share: metrics.totalRent > 0 ? (member.rent / metrics.totalRent) * 100 : 0, rent: member.rent, color: member.color }));

  function updateAssignments(unitIds: string[], assignment: DivisionAssignment) {
    if (!unitIds.length) return;
    if (memberView && (assignment === "shared" || unitIds.some((unitId) => publishedSharedUnitIds.includes(unitId)))) {
      setMessage("O patrimônio compartilhado é definido pelo gestor e não pode ser alterado nesta sugestão.");
      return;
    }
    setAssignments((current) => Object.fromEntries(Object.entries({ ...current, ...Object.fromEntries(unitIds.map((unitId) => [unitId, assignment])) })));
    setDirty(true); setSelectedInventoryId(null); setDraggingUnitIds([]);
    const firstUnit = units.find((unit) => unit.id === unitIds[0]);
    setMessage(assignment ? `${firstUnit?.buildingName ?? firstUnit?.code ?? "Unidade"}${unitIds.length > 1 ? ` · ${unitIds.length} unidades` : ""} atribuído a ${assignmentLabel(assignment, memberConfig)}.` : "Unidade removida da distribuição.");
  }

  function dropOn(destination: Destination, event?: React.DragEvent) {
    event?.preventDefault();
    const payload = event?.dataTransfer.getData("application/x-division-units") || event?.dataTransfer.getData("text/plain");
    let unitIds = draggingUnitIds;
    try { if (payload) unitIds = JSON.parse(payload) as string[]; } catch { if (payload) unitIds = [payload]; }
    updateAssignments(unitIds, destination);
  }

  async function loadSimulation(id: string, shouldConfirm = true) {
    if (shouldConfirm && dirty && !window.confirm("Há alterações não salvas. Trocar de simulação e descartá-las?")) return;
    const supabase = createSupabaseBrowserClient();
    if (!supabase) return;
    const result = await supabase.from("division_simulation_items").select("unit_id, assignment").eq("simulation_id", id);
    if (result.error) { setError(result.error.message); return; }
    const simulation = simulations.find((item) => item.id === id);
    const nextMembers = simulation?.members ?? createDefaultDivisionMembers(4);
    const available = new Set(units.map((unit) => unit.id));
    const next: Record<string, DivisionAssignment> = {}; let stale = 0;
    const legacyIds = ["paulo", "pedro", "aurora", "carlos"];
    for (const item of (result.data ?? []) as RawRow[]) {
      const unitId = item.unit_id ? String(item.unit_id) : "";
      if (!unitId || !available.has(unitId)) { stale += 1; continue; }
      const rawAssignment = String(item.assignment ?? "");
      const legacyIndex = legacyIds.indexOf(rawAssignment);
      const mappedAssignment = legacyIndex >= 0 ? nextMembers[legacyIndex]?.id : rawAssignment === "shared" ? "shared" : nextMembers.some((member) => member.id === rawAssignment) ? rawAssignment : null;
      if (mappedAssignment) next[unitId] = mappedAssignment;
    }
    const savedIncludedIds = simulation?.includedUnitIds ? simulation.includedUnitIds.filter((unitId) => available.has(unitId)) : [...available];
    setSelectedSimulationId(id); setSimulationName(simulation?.name ?? "Divisão"); setMemberConfig(nextMembers); setDivisionMode(simulation?.allocationMode ?? "unit"); setIncludedUnitIds([...new Set([...savedIncludedIds, ...(memberView ? publishedSharedUnitIds.filter((unitId) => available.has(unitId)) : [])])]); setAssignments(next); setStaleItems(stale); setDirty(false); setMessage("Simulação carregada."); setError("");
  }

  function startNewSimulation() {
    if (dirty && !window.confirm("Há alterações não salvas. Criar uma nova simulação?")) return;
    setSelectedSimulationId(null); setSimulationName("Nova divisão"); setMemberConfig(createDefaultDivisionMembers(4)); setDivisionMode("unit"); setIncludedUnitIds(units.map((unit) => unit.id)); setAssignments({}); setStaleItems(0); setDirty(false); setMessage("Nova simulação pronta para planejamento.");
  }

  async function persistScenario(id: string | null, name: string) {
    const supabase = createSupabaseBrowserClient();
    if (!supabase || !organizationId) throw new Error("Sessão indisponível.");
    const cleanName = name.trim() || "Divisão sem nome";
    let scenarioId = id;
    const scenarioPayload = { name: cleanName, allocation_mode: divisionMode, member_config: memberConfig, included_unit_ids: includedUnitIds };
    if (scenarioId) {
      let update = await supabase.from("division_simulations").update(scenarioPayload).eq("id", scenarioId).eq("organization_id", organizationId);
      if (update.error?.message.includes("included_unit_ids")) update = await supabase.from("division_simulations").update({ name: cleanName, allocation_mode: divisionMode, member_config: memberConfig }).eq("id", scenarioId).eq("organization_id", organizationId);
      if (update.error) throw update.error;
    } else {
      const user = (await supabase.auth.getUser()).data.user;
      let insert = await supabase.from("division_simulations").insert({ organization_id: organizationId, ...scenarioPayload, created_by: user?.id }).select("id").single();
      if (insert.error?.message.includes("included_unit_ids")) insert = await supabase.from("division_simulations").insert({ organization_id: organizationId, name: cleanName, allocation_mode: divisionMode, member_config: memberConfig, created_by: user?.id }).select("id").single();
      if (insert.error || !insert.data) throw insert.error ?? new Error("Não foi possível criar a simulação.");
      scenarioId = String(insert.data.id);
    }
    const remove = await supabase.from("division_simulation_items").delete().eq("simulation_id", scenarioId).eq("organization_id", organizationId);
    if (remove.error) throw remove.error;
    const rows = selectedUnits.filter((unit) => assignments[unit.id]).map((unit) => ({ simulation_id: scenarioId, organization_id: organizationId, unit_id: unit.id, assignment: assignments[unit.id], unit_code: unit.code, building_name: unit.buildingName, value_snapshot: unit.value ?? 0, rent_snapshot: unit.rent }));
    if (rows.length) { const insertItems = await supabase.from("division_simulation_items").insert(rows); if (insertItems.error) throw insertItems.error; }
    return { id: scenarioId, name: cleanName };
  }

  async function saveCurrent() {
    if (saving) return;
    setSaving(true); setError("");
    try {
      const result = await persistScenario(selectedSimulationId, simulationName);
      const next = { id: String(result.id), name: result.name, updatedAt: new Date().toISOString(), allocationMode: divisionMode, members: memberConfig, includedUnitIds };
      setSelectedSimulationId(next.id); setSimulationName(next.name); setSimulations((current) => [next, ...current.filter((item) => item.id !== next.id)]); setDirty(false); setMessage("Simulação salva com sucesso.");
    } catch (saveError) { setError(saveError instanceof Error ? saveError.message : "Não foi possível salvar a simulação."); }
    setSaving(false);
  }

  async function duplicateCurrent() {
    if (saving) return;
    setSaving(true); setError("");
    try {
      const result = await persistScenario(null, `${simulationName.trim() || "Divisão"} · cópia`);
      const next = { id: String(result.id), name: result.name, updatedAt: new Date().toISOString(), allocationMode: divisionMode, members: memberConfig, includedUnitIds };
      setSelectedSimulationId(next.id); setSimulationName(next.name); setSimulations((current) => [next, ...current]); setDirty(false); setMessage("Simulação duplicada.");
    } catch (saveError) { setError(saveError instanceof Error ? saveError.message : "Não foi possível duplicar a simulação."); }
    setSaving(false);
  }

  async function deleteCurrent() {
    if (!selectedSimulationId || !organizationId || !window.confirm("Excluir esta simulação? Esta ação não altera os imóveis originais.")) return;
    const supabase = createSupabaseBrowserClient(); if (!supabase) return;
    const result = await supabase.from("division_simulations").delete().eq("id", selectedSimulationId).eq("organization_id", organizationId);
    if (result.error) { setError(result.error.message); return; }
    const nextList = simulations.filter((item) => item.id !== selectedSimulationId);
    setSimulations(nextList); setSelectedSimulationId(null); setSimulationName("Nova divisão"); setMemberConfig(createDefaultDivisionMembers(4)); setDivisionMode("unit"); setIncludedUnitIds(units.map((unit) => unit.id)); setAssignments({}); setDirty(false); setMessage("Simulação excluída. Uma nova simulação está pronta.");
  }

  async function restoreCurrent() {
    if (selectedSimulationId) await loadSimulation(selectedSimulationId, false);
  }

  function clearCurrent() {
    if (!window.confirm("Limpar toda a distribuição atual? A última versão salva continuará disponível para restauração.")) return;
    setAssignments({}); setDirty(true); setSelectedInventoryId(null); setMessage("Distribuição limpa. Salve para registrar este estado.");
  }

  function changeMemberCount(value: string) {
    const count = Math.max(1, Math.min(10, Number(value) || 1));
    setMemberConfig((current) => {
      const defaults = createDefaultDivisionMembers(count);
      return defaults.map((member, index) => ({ ...member, name: current[index]?.name ?? member.name, color: current[index]?.color ?? member.color }));
    });
    setAssignments((current) => Object.fromEntries(Object.entries(current).filter(([, assignment]) => assignment === "shared" || typeof assignment === "string" && assignment.startsWith("member-") && Number(assignment.slice(7)) <= count)));
    setDirty(true);
    setMessage(`${count} membros participarão desta divisão. Você pode editar os nomes abaixo.`);
  }

  function renameMember(id: DivisionMemberId, name: string) {
    setMemberConfig((current) => current.map((member) => member.id === id ? { ...member, name: name || `Membro ${current.findIndex((item) => item.id === id) + 1}` } : member));
    setDirty(true);
  }

  async function saveSharedForMembers() {
    if (!authorized || savingShared || !organizationId) return;
    const supabase = createSupabaseBrowserClient();
    if (!supabase) return;
    setSavingShared(true); setError("");
    try {
      const sharedBuildingIds = new Set(units.filter((unit) => assignments[unit.id] === "shared").map((unit) => unit.buildingId));
      const sharedIds = units.filter((unit) => sharedBuildingIds.has(unit.buildingId)).map((unit) => unit.id);
      const remove = await supabase.from("division_member_shared_items").delete().eq("organization_id", organizationId);
      if (remove.error) throw remove.error;
      if (sharedIds.length) {
        const insert = await supabase.from("division_member_shared_items").insert(sharedIds.map((unitId) => ({ organization_id: organizationId, unit_id: unitId })));
        if (insert.error) throw insert.error;
      }
      setPublishedSharedUnitIds(sharedIds);
      setMessage(sharedIds.length ? "Patrimônio compartilhado salvo para os membros. Os imóveis foram fixados por prédio inteiro." : "Patrimônio compartilhado limpo para os membros.");
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "Não foi possível salvar o patrimônio compartilhado.");
    } finally {
      setSavingShared(false);
    }
  }

  function buildSuggestion(mode: "unit" | "building", keepSharedValue = keepShared, priorities = suggestionPriorities) {
    const model = calculationModel(selectedUnits, assignments, mode);
    const suggested = suggestDivision(model.units, model.assignments, keepSharedValue, priorities, memberConfig);
    return expandCalculationAssignments(selectedUnits, suggested, mode);
  }

  function suggest() {
    setSuggestionMode(divisionMode);
    setSuggestedAssignments(buildSuggestion(divisionMode)); setMessage("Proposta pronta para revisão. Nada foi alterado ainda.");
  }

  function metricsForAssignments(nextAssignments: Record<string, DivisionAssignment>, mode = divisionMode) {
    const model = calculationModel(selectedUnits, nextAssignments, mode);
    return calculateDivision(model.units, model.assignments, memberConfig);
  }

  function openTransfer(source: DivisionMemberId) {
    const target = memberConfig.find((member) => member.id !== source)?.id ?? null;
    setTransferSource(source); setTransferTarget(target);
  }

  function swapAll() {
    if (!transferSource || !transferTarget || transferSource === transferTarget) return;
    const sourceUnits = assignedByDestination[transferSource];
    const targetUnits = assignedByDestination[transferTarget];
    setAssignments((current) => {
      const next = { ...current };
      for (const unit of sourceUnits) next[unit.id] = transferTarget;
      for (const unit of targetUnits) next[unit.id] = transferSource;
      return next;
    });
    setDirty(true); setSelectedInventoryId(null); setDraggingUnitIds([]);
    const sourceName = memberConfig.find((member) => member.id === transferSource)?.name ?? "Membro";
    const targetName = memberConfig.find((member) => member.id === transferTarget)?.name ?? "Membro";
    setMessage(`Troca concluída: ${sourceName} recebeu as atribuições de ${targetName} e vice-versa.`);
    setTransferSource(null); setTransferTarget(null);
  }

  const transferContext: TransferContextValue = {
    open: openTransfer,
    source: transferSource,
    target: transferTarget,
    setTarget: (target) => setTransferTarget(target),
    cancel: () => { setTransferSource(null); setTransferTarget(null); },
    confirm: swapAll,
    sourceUnitCount: transferSource ? assignedByDestination[transferSource].reduce((sum, unit) => sum + unit.quantity, 0) : 0,
    targetUnitCount: transferTarget ? assignedByDestination[transferTarget].reduce((sum, unit) => sum + unit.quantity, 0) : 0,
  };

  const activeTab = memberView ? "property" : divisionTab;
  const selectedUnitId = selectedInventoryId;
  if (loading || (loadingData && activeTab === "property")) return <div className="content"><div className="empty-state"><Scale size={28} /><p>Carregando a central de divisão...</p></div></div>;
  if (!canViewDivision) return <div className="content"><div className="access-gate-card panel division-access-card"><LockKeyhole size={27} /><h2>Acesso restrito</h2><p>A Divisão Patrimonial está disponível apenas para membros da holding.</p></div></div>;
  if (error && !units.length && activeTab === "property") return <div className="content"><div className="empty-state"><AlertTriangle size={28} /><h3>Não foi possível abrir a Divisão</h3><p>{error}</p></div></div>;

  return <TransferContext.Provider value={transferContext}><div className="content division-page">
    {!memberView && <div className="division-tabs panel" role="tablist" aria-label="Tipo de divisão"><button className={divisionTab === "income" ? "division-tab active" : "division-tab"} onClick={() => setDivisionTab("income")} role="tab" aria-selected={divisionTab === "income"}><CircleDollarSign size={15} /><span><strong>Divisão de rendimentos</strong><small>Meta mensal e relatórios</small></span></button><button className={divisionTab === "property" ? "division-tab active" : "division-tab"} onClick={() => setDivisionTab("property")} role="tab" aria-selected={divisionTab === "property"}><Scale size={15} /><span><strong>Divisão de imóveis</strong><small>Unidades e prédios inteiros</small></span></button></div>}
    {activeTab === "income" ? <IncomeDivisionPanel /> : <>
    <div className="page-heading division-heading"><div><div className="eyebrow"><Scale size={13} /> {memberView ? "Sugestão patrimonial" : "Planejamento patrimonial"}</div><h1>Divisão de imóveis</h1><p className="subtitle">{memberView ? "Monte uma sugestão de divisão para os imóveis disponíveis. O patrimônio compartilhado definido pelo gestor permanece fixo." : "Distribua imóveis em cenários de planejamento sem alterar a titularidade real dos imóveis."}</p></div><div className="page-heading-actions"><button className="button button-ghost" onClick={suggest} disabled={!selectedUnits.length}><BarChart3 size={14} /> Sugerir divisão equilibrada</button>{authorized && <button className="button button-primary" onClick={() => void saveCurrent()} disabled={saving}>{saving ? "Salvando…" : <><Save size={14} /> Salvar simulação</>}</button>}</div></div>
    {authorized && <div className="division-toolbar panel"><div className="division-scenario-select"><label htmlFor="division-scenario">Simulação ativa</label><select id="division-scenario" value={selectedSimulationId ?? "new"} onChange={(event) => event.target.value === "new" ? startNewSimulation() : void loadSimulation(event.target.value)}><option value="new">Nova simulação</option>{simulations.map((simulation) => <option value={simulation.id} key={simulation.id}>{simulation.name}</option>)}</select></div><label className="division-name-field"><span>Nome do cenário</span><input value={simulationName} onChange={(event) => { setSimulationName(event.target.value); setDirty(true); }} placeholder="Ex.: Divisão 01 — Equilíbrio patrimonial" /></label><div className="division-toolbar-actions"><button className="icon-btn" onClick={() => void duplicateCurrent()} title="Duplicar simulação" aria-label="Duplicar simulação"><Copy size={15} /></button><button className="icon-btn" onClick={() => void restoreCurrent()} disabled={!selectedSimulationId} title="Restaurar última versão salva" aria-label="Restaurar última versão salva"><RotateCcw size={15} /></button><button className="icon-btn" onClick={clearCurrent} title="Limpar distribuição" aria-label="Limpar distribuição"><Trash2 size={15} /></button>{selectedSimulationId && <button className="icon-btn danger-icon" onClick={() => void deleteCurrent()} title="Excluir simulação" aria-label="Excluir simulação"><X size={16} /></button>}</div></div>}
    <DivisionMemberConfiguration members={memberConfig} onCountChange={changeMemberCount} onRename={renameMember} readOnly={false} />
    <DivisionScopeSelector units={units} includedUnitIds={includedUnitIds} divisionMode={divisionMode} memberView={memberView} publishedSharedUnitIds={publishedSharedUnitIds} visibleUnits={scopeVisibleUnits} visibleBuildings={scopeVisibleBuildings} onModeChange={(mode) => { if (!authorized) return; changeDivisionMode(mode); }} onToggleUnit={(unitId) => updateIncludedUnitIds([unitId], !includedSet.has(unitId))} onToggleBuilding={toggleScopeBuilding} onSelectAll={selectAllScope} onClear={clearScope} />
    {error && <div className="division-alert error"><AlertTriangle size={14} /> {error}</div>}{message && <div className="division-alert"><Check size={14} /> {message}</div>}{staleItems > 0 && <div className="division-alert warning"><AlertTriangle size={14} /> {staleItems} unidade(s) salvas nesta simulação não estão mais no cadastro atual. Elas foram mantidas apenas como histórico e não entram nos cálculos.</div>}
    <div className="metrics division-metrics"><DivisionMetric title="Patrimônio selecionado" value={compactBrl(metrics.totalValue)} foot={`${selectedUnits.length} unidades · ${metrics.unitsWithoutValue} sem avaliação`} icon={<Layers3 size={15} />} /><DivisionMetric title="Patrimônio distribuído" value={compactBrl(metrics.distributedValue)} foot={`${metrics.distributedUnits} unidades atribuídas`} icon={<Check size={15} />} /><DivisionMetric title="Patrimônio pendente" value={compactBrl(metrics.pendingValue)} foot={`${metrics.pendingUnits} unidades aguardando`} icon={<AlertTriangle size={15} />} /><DivisionMetric title="Renda mensal prevista" value={brl(metrics.totalRent)} foot="Valor cadastrado, inclusive desocupados" icon={<BarChart3 size={15} />} /><DivisionMetric title="Meta patrimonial por membro" value={compactBrl(metrics.memberTargetValue)} foot="25% do patrimônio selecionado" icon={<Scale size={15} />} /><DivisionMetric title="Meta de renda por membro" value={brl(metrics.memberTargetRent)} foot="25% da renda selecionada" icon={<UsersRound size={15} />} /></div>
    <div className="division-workspace"><section className="panel division-inventory"><div className="panel-heading"><div><h2>{divisionMode === "building" ? "Imóveis selecionados" : "Unidades selecionadas"}</h2><p>{divisionMode === "building" ? "Selecione ou arraste prédios inteiros para um destino." : "Selecione por clique ou arraste para um destino."}</p></div><span className="division-counter">{divisionMode === "building" ? `${visibleBuildings.length} de ${buildingOptions.length} imóveis` : `${visibleUnits.length} de ${selectedUnits.length} unidades`}</span></div><div className="division-filters"><label className="division-search"><Search size={14} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Buscar imóvel ou unidade" /></label><select value={buildingFilter} onChange={(event) => setBuildingFilter(event.target.value)} aria-label="Filtrar prédio"><option value="all">Todos os prédios</option>{buildingOptions.map(([id, name]) => <option value={id} key={id}>{name}</option>)}</select><select value={typeFilter} onChange={(event) => setTypeFilter(event.target.value)} aria-label="Filtrar tipo"><option value="all">Todos os tipos</option>{typeOptions.map((type) => <option value={type} key={type}>{type}</option>)}</select><select value={occupancyFilter} onChange={(event) => setOccupancyFilter(event.target.value)} aria-label="Filtrar situação"><option value="all">Todas as situações</option><option value="occupied">Alugados</option><option value="vacant">Desocupados</option></select><select value={divisionFilter} onChange={(event) => setDivisionFilter(event.target.value)} aria-label="Filtrar status da divisão"><option value="all">Todos os status</option><option value="available">Disponíveis</option><option value="distributed">Distribuídos</option><option value="shared">Compartilhados</option></select></div><div className="division-inventory-list">{divisionMode === "building" ? (visibleBuildings.length ? visibleBuildings.map((building) => <InventoryBuildingCard key={building.buildingId} name={building.name} units={building.units} assignments={assignments} selected={selectedInventoryId === building.buildingId} locked={memberView && building.units.some((unit) => publishedSharedUnitIds.includes(unit.id))} onSelect={() => setSelectedInventoryId((current) => current === building.buildingId ? null : building.buildingId)} onDragStart={(event) => { const ids = building.units.map((unit) => unit.id); setDraggingUnitIds(ids); event.dataTransfer.setData("application/x-division-units", JSON.stringify(ids)); event.dataTransfer.setData("text/plain", JSON.stringify(ids)); }} />) : <div className="division-empty"><Search size={21} /><p>Nenhum imóvel corresponde aos filtros atuais ou todos ficaram fora do escopo.</p></div>) : (visibleUnits.length ? visibleUnits.map((unit) => <InventoryCard key={unit.id} unit={unit} assignment={assignments[unit.id] ?? null} selected={selectedInventoryId === unit.id} locked={memberView && publishedSharedUnitIds.includes(unit.id)} onSelect={() => setSelectedInventoryId((current) => current === unit.id ? null : unit.id)} onDragStart={(event) => { setDraggingUnitIds([unit.id]); event.dataTransfer.setData("application/x-division-units", JSON.stringify([unit.id])); event.dataTransfer.setData("text/plain", unit.id); }} />) : <div className="division-empty"><Search size={21} /><p>Nenhuma unidade corresponde aos filtros atuais ou todos ficaram fora do escopo.</p></div>)}</div>{selectedInventoryId && <div className="division-selection-bar"><span><Check size={14} /> {divisionMode === "building" ? "Imóvel selecionado" : "Unidade selecionada"}: <strong>{divisionMode === "building" ? selectedUnits.find((unit) => unit.buildingId === selectedInventoryId)?.buildingName : selectedUnits.find((unit) => unit.id === selectedInventoryId)?.code}</strong></span><button className="icon-btn" onClick={() => setSelectedInventoryId(null)} aria-label="Cancelar seleção"><X size={15} /></button></div>}</section><section className="division-board"><div className="division-board-heading"><div><h2>Destinos da divisão</h2><p>{selectedUnitId ? "Escolha uma caixa para atribuir a seleção." : "Arraste unidades ou imóveis entre as caixas para reorganizar o cenário."}</p></div><span className="division-board-legend"><span className="legend-dot" /> {memberView ? "Sugestão local" : "Atualização instantânea"}</span></div><div className="division-destinations">{memberConfig.map((member) => <DestinationCard key={member.id} destination={member.id} members={memberConfig} units={assignedByDestination[member.id]} metrics={metrics} divisionMode={divisionMode} selectedUnitId={selectedInventoryId} locked={false} onDrop={dropOn} onSelectDestination={() => updateAssignments(selectedUnitIds, member.id)} onDragStart={(event, unitId) => { setDraggingUnitIds([unitId]); event.dataTransfer.setData("application/x-division-units", JSON.stringify([unitId])); event.dataTransfer.setData("text/plain", unitId); }} onRemove={(unitId) => updateAssignments([unitId], null)} />)}<DestinationCard destination="shared" members={memberConfig} units={assignedByDestination.shared} metrics={metrics} divisionMode={divisionMode} selectedUnitId={selectedInventoryId} locked={memberView} canPublishShared={authorized} sharedSaved={publishedSharedUnitIds.length > 0 && publishedSharedUnitIds.every((unitId) => assignments[unitId] === "shared")} savingShared={savingShared} onSaveShared={() => void saveSharedForMembers()} onDrop={dropOn} onSelectDestination={() => updateAssignments(selectedUnitIds, "shared")} onDragStart={(event, unitId) => { setDraggingUnitIds([unitId]); event.dataTransfer.setData("application/x-division-units", JSON.stringify([unitId])); event.dataTransfer.setData("text/plain", unitId); }} onRemove={(unitId) => updateAssignments([unitId], null)} /></div></section></div>
    <section className="panel division-balance-panel"><div className="panel-heading"><div><h2>Equilíbrio da divisão</h2><p>Desvio médio absoluto de cada membro em relação à meta de 25%. Quanto maior, mais próximo do equilíbrio.</p></div><div className={`division-score ${scoreTone(metrics.consolidatedBalance)}`}><small>Consolidado · 50% patrimônio + 50% renda</small><strong>{scoreLabel(metrics.consolidatedBalance)}</strong></div></div><div className="division-balance-grid"><BalanceScore label="Equilíbrio patrimonial" score={metrics.propertyBalance} target={metrics.memberTargetValue} value={brl(metrics.memberTargetValue)} /><BalanceScore label="Equilíbrio de renda" score={metrics.incomeBalance} target={metrics.memberTargetRent} value={brl(metrics.memberTargetRent)} /></div><details className="division-methodology"><summary><CircleHelp size={14} /> Como o indicador é calculado</summary><p>Para cada dimensão, calculamos o desvio percentual absoluto de cada membro em relação à meta de 25%, fazemos a média e aplicamos <strong>100 − desvio médio</strong>, limitado entre 0% e 100%. O consolidado usa pesos iguais entre patrimônio e renda. Imóveis compartilhados entram com 25% em cada membro.</p></details></section>
    <section className="division-comparison-grid"><ChartPanel title="Patrimônio por membro" subtitle="Participação no patrimônio distribuído e compartilhado." data={propertyChart} dataKey="share" valueKey="amount" /><ChartPanel title="Renda mensal por membro" subtitle="Participação na renda mensal prevista." data={incomeChart} dataKey="share" valueKey="rent" /></section>
     <section className="panel division-table-panel"><div className="panel-heading"><div><h2>Comparativo entre membros</h2><p>Valores individuais já incorporam a fração de 25% dos imóveis compartilhados.</p></div></div><div className="table-wrap"><table className="division-table"><thead><tr><th>Membro</th><th>Patrimônio</th><th>% do total</th><th>Diferença da meta</th><th>Renda mensal</th><th>Diferença da meta</th></tr></thead><tbody>{metrics.members.map((member) => <tr key={member.id}><td><span className="division-member-name"><span className="member-color" style={{ background: member.color }} />{member.name}</span></td><td><strong>{brl(member.value)}</strong></td><td>{member.share.toFixed(1)}%</td><td className={member.valueDifference >= 0 ? "positive" : "negative"}>{member.valueDifference >= 0 ? "+" : "−"}{brl(Math.abs(member.valueDifference))}</td><td><strong>{brl(member.rent)}</strong></td><td className={member.rentDifference >= 0 ? "positive" : "negative"}>{member.rentDifference >= 0 ? "+" : "−"}{brl(Math.abs(member.rentDifference))}</td></tr>)}</tbody></table></div></section>
     <EqualizationSummary metrics={metrics} members={memberConfig} transfers={equalizationTransfers} onDownload={() => downloadDivisionPdf({ simulationName, metrics, members: memberConfig, transfers: equalizationTransfers, units: selectedUnits, assignments, divisionMode })} />
    {suggestedAssignments && <div className="modal-backdrop"><div className="edit-modal division-suggestion-modal"><div className="panel-heading"><div><div className="eyebrow"><BarChart3 size={13} /> Proposta automática</div><h2>Aplicar sugestão equilibrada?</h2><p>{suggestionMode === "building" ? "A proposta considera prédios inteiros." : "A proposta reorganiza unidades individuais."} {suggestionPriorities.value && suggestionPriorities.rent ? "Ela prioriza patrimônio e renda mensal." : suggestionPriorities.value ? "Ela prioriza o valor dos imóveis." : suggestionPriorities.rent ? "Ela prioriza a renda mensal." : "Ela busca equilibrar a quantidade de unidades."} O que já está compartilhado {keepShared ? "será mantido compartilhado" : "também poderá ser redistribuído"}.</p></div><button className="icon-btn" onClick={() => setSuggestedAssignments(null)} aria-label="Fechar"><X size={16} /></button></div><div className="suggestion-preview"><SuggestionPreview label="Estado atual" metrics={metrics} /><SuggestionPreview label="Após a sugestão" metrics={metricsForAssignments(suggestedAssignments, suggestionMode)} /></div><div className="division-suggestion-options"><label className="checkbox-field"><input type="checkbox" checked={suggestionPriorities.value} onChange={(event) => { const nextPriorities = { ...suggestionPriorities, value: event.target.checked }; setSuggestionPriorities(nextPriorities); setSuggestedAssignments(buildSuggestion(suggestionMode, keepShared, nextPriorities)); }} /> Priorizar valor dos imóveis</label><label className="checkbox-field"><input type="checkbox" checked={suggestionPriorities.rent} onChange={(event) => { const nextPriorities = { ...suggestionPriorities, rent: event.target.checked }; setSuggestionPriorities(nextPriorities); setSuggestedAssignments(buildSuggestion(suggestionMode, keepShared, nextPriorities)); }} /> Priorizar renda mensal</label><label className="checkbox-field"><input type="checkbox" checked={suggestionMode === "building"} onChange={(event) => { const nextMode = event.target.checked ? "building" : "unit"; setSuggestionMode(nextMode); setSuggestedAssignments(buildSuggestion(nextMode, keepShared, suggestionPriorities)); }} /> Considerar imóveis/prédios inteiros nesta sugestão</label><label className="checkbox-field"><input type="checkbox" checked={keepShared} onChange={(event) => { const nextKeepShared = event.target.checked; setKeepShared(nextKeepShared); setSuggestedAssignments(buildSuggestion(suggestionMode, nextKeepShared, suggestionPriorities)); }} /> Manter imóveis compartilhados fixos</label></div><div className="onboarding-actions"><button className="button button-ghost" onClick={() => setSuggestedAssignments(null)}>Cancelar</button><button className="button button-primary" onClick={() => { setDivisionMode(suggestionMode); setAssignments(suggestedAssignments); setSelectedInventoryId(null); setSuggestedAssignments(null); setDirty(true); setMessage("Sugestão aplicada. Revise e salve quando estiver pronto."); }}><Check size={14} /> Aplicar proposta</button></div></div></div>}
  </>}
  </div></TransferContext.Provider>;
}

function DivisionMemberConfiguration({ members, onCountChange, onRename, readOnly }: { members: DivisionMember[]; onCountChange: (value: string) => void; onRename: (id: DivisionMemberId, name: string) => void; readOnly: boolean }) {
  return <section className="panel division-members-config"><div className="panel-heading"><div><div className="eyebrow"><UsersRound size={13} /> Participantes da divisão</div><h2>Quem participa desta simulação?</h2><p>Use nomes personalizados ou mantenha Membro 1, Membro 2 e assim por diante.</p></div><label className="division-member-count"><span>Quantidade</span><select value={members.length} disabled={readOnly} onChange={(event) => onCountChange(event.target.value)}>{Array.from({ length: 10 }, (_, index) => <option value={index + 1} key={index + 1}>{index + 1} {index === 0 ? "membro" : "membros"}</option>)}</select></label></div><div className="division-member-config-grid">{members.map((member, index) => <label className="division-member-config-field" key={member.id}><span className="member-color" style={{ background: member.color }} /><span>Membro {index + 1}</span><input value={member.name} disabled={readOnly} onChange={(event) => onRename(member.id, event.target.value)} onFocus={(event) => event.currentTarget.select()} aria-label={`Nome do Membro ${index + 1}`} /></label>)}</div></section>;
}

function DivisionScopeSelector({ units, includedUnitIds, divisionMode, memberView, publishedSharedUnitIds, visibleUnits, visibleBuildings, onModeChange, onToggleUnit, onToggleBuilding, onSelectAll, onClear }: { units: DivisionUnit[]; includedUnitIds: string[]; divisionMode: "unit" | "building"; memberView: boolean; publishedSharedUnitIds: string[]; visibleUnits: DivisionUnit[]; visibleBuildings: Array<{ buildingId: string; name: string; units: DivisionUnit[] }>; onModeChange: (mode: "unit" | "building") => void; onToggleUnit: (unitId: string) => void; onToggleBuilding: (buildingId: string) => void; onSelectAll: () => void; onClear: () => void }) {
  const included = new Set(includedUnitIds);
  const fixed = new Set(publishedSharedUnitIds);
  const selectedCount = units.filter((unit) => included.has(unit.id)).length;
  const visibleCount = divisionMode === "building" ? visibleBuildings.length : visibleUnits.length;
  return <section className="panel division-scope-panel"><div className="panel-heading"><div><div className="eyebrow"><Layers3 size={13} /> Escopo da divisão</div><h2>Quais imóveis participarão?</h2><p>Marque primeiro todos os imóveis que devem aparecer na tabela. O que ficar fora desta seleção não entra nos cálculos, sugestões, trocas ou PDF.</p></div><div className="division-scope-summary"><strong>{selectedCount}</strong><span>de {units.length} unidades selecionadas</span></div></div><div className="division-scope-controls"><div className="division-scope-modes" role="radiogroup" aria-label="Forma de divisão"><label className={divisionMode === "unit" ? "division-scope-mode active" : "division-scope-mode"}><input type="radio" name="division-scope-mode" checked={divisionMode === "unit"} disabled={memberView} onChange={() => onModeChange("unit")} /><span><strong>Unidades individuais</strong><small>Cada unidade pode ir para um membro diferente.</small></span></label><label className={divisionMode === "building" ? "division-scope-mode active" : "division-scope-mode"}><input type="radio" name="division-scope-mode" checked={divisionMode === "building"} disabled={memberView} onChange={() => onModeChange("building")} /><span><strong>Imóveis/prédios inteiros</strong><small>Todas as unidades do imóvel permanecem juntas.</small></span></label></div><div className="division-scope-actions"><button type="button" className="button button-ghost button-small" onClick={onSelectAll}><Check size={13} /> Selecionar todos</button><button type="button" className="button button-ghost button-small" onClick={onClear}><X size={13} /> Limpar seleção</button></div></div><div className="division-scope-note">{memberView ? "O modo de imóveis/prédios inteiros está fixado para membros. O patrimônio compartilhado pelo gestor não pode ser retirado." : "Você pode trocar o modo a qualquer momento; a seleção dos imóveis é preservada."} {visibleCount < (divisionMode === "building" ? new Set(units.map((unit) => unit.buildingId)).size : units.length) ? "A lista abaixo respeita os filtros da tabela." : ""}</div><div className="division-scope-list">{divisionMode === "building" ? (visibleBuildings.length ? visibleBuildings.map((building) => { const checked = building.units.length > 0 && building.units.every((unit) => included.has(unit.id)); const locked = memberView && building.units.some((unit) => fixed.has(unit.id)); return <label className={checked ? "division-scope-item selected" : "division-scope-item"} key={building.buildingId}><input type="checkbox" checked={checked} disabled={locked} onChange={() => onToggleBuilding(building.buildingId)} /><span className="division-scope-item-main"><strong>{building.name}</strong><small>{building.units.length} {building.units.length === 1 ? "unidade" : "unidades"} · {compactBrl(buildingValueOf(building.units))}</small></span><span className="division-scope-item-status">{locked ? "Fixo pelo gestor" : checked ? "Participa" : "Fora da divisão"}</span></label>; }) : <div className="division-empty"><Search size={20} /><p>Nenhum imóvel corresponde aos filtros atuais.</p></div>) : (visibleUnits.length ? visibleUnits.map((unit) => { const checked = included.has(unit.id); const locked = memberView && fixed.has(unit.id); return <label className={checked ? "division-scope-item selected" : "division-scope-item"} key={unit.id}><input type="checkbox" checked={checked} disabled={locked} onChange={() => onToggleUnit(unit.id)} /><span className="division-scope-item-main"><strong>{unit.buildingName} · {unit.code}</strong><small>{unit.type} · {valueLabel(unit.value)} · {brl(unit.rent)}/mês</small></span><span className="division-scope-item-status">{locked ? "Fixo pelo gestor" : checked ? "Participa" : "Fora da divisão"}</span></label>; }) : <div className="division-empty"><Search size={20} /><p>Nenhuma unidade corresponde aos filtros atuais.</p></div>)}</div></section>;
}

function DivisionMetric({ title, value, foot, icon }: { title: string; value: string; foot: string; icon: React.ReactNode }) {
  return <div className="metric-card"><div className="metric-top"><span>{title}</span><span className="metric-icon">{icon}</span></div><div className="metric-value">{value}</div><div className="metric-foot">{foot}</div></div>;
}

function EqualizationSummary({ metrics, members, transfers, onDownload }: { metrics: DivisionMetrics; members: DivisionMember[]; transfers: EqualizationTransfer[]; onDownload: () => void }) {
  return <section className="panel division-equalization-panel"><div className="panel-heading"><div><div className="eyebrow"><ArrowRightLeft size={13} /> Fechamento da divisão</div><h2>Resumo para igualar</h2><p>Transferências estimadas para que cada membro termine com o mesmo valor patrimonial.</p></div><button type="button" className="button button-primary" onClick={onDownload}><Download size={14} /> Gerar PDF</button></div>{transfers.length ? <div className="division-equalization-list">{transfers.map((transfer, index) => <div className="division-equalization-row" key={`${transfer.fromId}-${transfer.toId}-${index}`}><span className="division-equalization-person"><span className="member-color" style={{ background: members.find((member) => member.id === transfer.fromId)?.color }} /><strong>{transfer.fromName}</strong><small>deve pagar</small></span><ArrowRightLeft size={15} className="division-equalization-arrow" /><span className="division-equalization-person"><span className="member-color" style={{ background: members.find((member) => member.id === transfer.toId)?.color }} /><strong>{transfer.toName}</strong><small>deve receber</small></span><strong className="division-equalization-amount">{brl(transfer.amount)}</strong></div>)}</div> : <div className="division-equalization-empty"><Check size={18} /><div><strong>Divisão já igualitária</strong><span>Não há transferências estimadas entre os membros.</span></div></div>}<div className="division-equalization-note">Cálculo baseado em {brl(metrics.memberTargetValue)} de patrimônio alvo por membro. Imóveis compartilhados entram proporcionalmente para todos.</div></section>;
}

function InventoryCard({ unit, assignment, selected, locked, onSelect, onDragStart }: { unit: DivisionUnit; assignment: DivisionAssignment; selected: boolean; locked: boolean; onSelect: () => void; onDragStart: (event: React.DragEvent<HTMLDivElement>) => void }) {
  return <div className={`division-unit-card ${selected ? "selected" : ""} ${assignment ? "assigned" : ""} ${locked ? "locked" : ""}`} draggable={!locked} onDragStart={locked ? undefined : onDragStart} onClick={locked ? undefined : onSelect} onKeyDown={(event) => { if (!locked && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); onSelect(); } }} role="button" tabIndex={locked ? -1 : 0} aria-pressed={selected} aria-disabled={locked}><div className="division-unit-icon">{locked ? <LockKeyhole size={13} /> : <GripVertical size={14} />}</div><div className="division-unit-main"><strong>{unit.code}</strong><span>{unit.buildingName} · {unit.type}{unit.quantity > 1 ? ` · ${unit.quantity} un.` : ""}</span><small><span className={`division-status status-${isOccupied(unit.status) ? "occupied" : "vacant"}`} /> {statusLabels[unit.status] ?? unit.status}</small></div><div className="division-unit-values"><strong className={unit.value == null ? "division-pending-value" : ""}>{valueLabel(unit.value)}</strong><small>{brl(unit.rent)}/mês</small></div>{assignment && <span className={`division-assignment-tag ${assignment === "shared" ? "shared" : ""}`}>{assignmentLabel(assignment, createDefaultDivisionMembers(4))}</span>}</div>;
}

function InventoryBuildingCard({ name, units, assignments, selected, locked, onSelect, onDragStart }: { name: string; units: DivisionUnit[]; assignments: Record<string, DivisionAssignment>; selected: boolean; locked: boolean; onSelect: () => void; onDragStart: (event: React.DragEvent<HTMLDivElement>) => void }) {
  const value = buildingValueOf(units);
  const rent = units.reduce((sum, unit) => sum + unit.rent, 0);
  const state = buildingDivisionState(units, assignments);
  const stateLabel = state === "available" ? "Disponível" : state === "shared" ? "Compartilhado" : "Distribuído";
  return <div className={`division-building-card ${selected ? "selected" : ""} ${locked ? "locked" : ""}`} draggable={!locked} onDragStart={locked ? undefined : onDragStart} onClick={locked ? undefined : onSelect} onKeyDown={(event) => { if (!locked && (event.key === "Enter" || event.key === " ")) { event.preventDefault(); onSelect(); } }} role="button" tabIndex={locked ? -1 : 0} aria-pressed={selected} aria-disabled={locked}><div className="division-building-icon">{locked ? <LockKeyhole size={13} /> : <GripVertical size={14} />}</div><div className="division-unit-main"><strong>{name}</strong><span>{units.reduce((sum, unit) => sum + unit.quantity, 0)} unidades cadastradas</span><small><span className={`division-status status-${state}`} /> {locked ? "Compartilhado pelo gestor" : stateLabel}</small></div><div className="division-building-values"><strong>{valueLabel(value || null)}</strong><small>{brl(rent)}/mês</small></div></div>;
}

function TransferDialog({ transfer, members }: { transfer: TransferContextValue; members: DivisionMember[] }) {
  if (!transfer.source) return null;
  const sourceName = members.find((member) => member.id === transfer.source)?.name ?? "Membro";
  const targetName = members.find((member) => member.id === transfer.target)?.name ?? "outro membro";
  return <div className="modal-backdrop"><section className="edit-modal division-transfer-modal"><div className="panel-heading"><div><div className="eyebrow"><ArrowRightLeft size={13} /> Troca em lote</div><h2>Trocar imóveis atribuídos</h2><p>{sourceName} receberá as {transfer.targetUnitCount} unidades de {targetName}, e {targetName} receberá as {transfer.sourceUnitCount} unidades de {sourceName}.</p></div><button className="icon-btn" onClick={transfer.cancel} aria-label="Fechar"><X size={16} /></button></div><label>Trocar com<select value={transfer.target ?? ""} onChange={(event) => transfer.setTarget(event.target.value as DivisionMemberId)}>{members.filter((member) => member.id !== transfer.source).map((member) => <option value={member.id} key={member.id}>{member.name}</option>)}</select></label><div className="onboarding-actions"><button type="button" className="button button-ghost" onClick={transfer.cancel}>Cancelar</button><button type="button" className="button button-primary" onClick={transfer.confirm} disabled={!transfer.target}><ArrowRightLeft size={14} /> Confirmar troca</button></div></section></div>;
}

function DestinationCard({ destination, members, units, metrics, divisionMode, selectedUnitId, locked, canPublishShared, sharedSaved, savingShared, onSaveShared, onDrop, onSelectDestination, onDragStart, onRemove }: { destination: Destination; members: DivisionMember[]; units: DivisionUnit[]; metrics: DivisionMetrics; divisionMode: "unit" | "building"; selectedUnitId: string | null; locked: boolean; canPublishShared?: boolean; sharedSaved?: boolean; savingShared?: boolean; onSaveShared?: () => void; onDrop: (destination: Destination, event: React.DragEvent<HTMLDivElement>) => void; onSelectDestination: () => void; onDragStart: (event: React.DragEvent<HTMLDivElement>, unitId: string) => void; onRemove: (unitId: string) => void }) {
  const transfer = useContext(TransferContext);
  const member = destination === "shared" ? null : members.find((item) => item.id === destination);
  const memberTotals = member ? metrics.members.find((item) => item.id === member.id) : null;
  const unitCount = units.reduce((sum, unit) => sum + unit.quantity, 0);
  const value = destination === "shared" ? (divisionMode === "building" ? [...new Map(units.map((unit) => [unit.buildingId, unit])).values()].reduce((sum, unit) => sum + buildingValueOf(units.filter((item) => item.buildingId === unit.buildingId)), 0) : units.reduce((sum, unit) => sum + (unit.value ?? 0), 0)) : memberTotals?.value ?? 0;
  const rent = destination === "shared" ? units.reduce((sum, unit) => sum + unit.rent, 0) : memberTotals?.rent ?? 0;
  return <><div className={`division-destination ${destination === "shared" ? "shared-destination" : ""} ${locked ? "locked" : ""}`} onDragOver={(event) => event.preventDefault()} onDrop={locked ? undefined : (event) => onDrop(destination, event)}><div className="division-destination-heading"><div className="division-destination-title"><span className="destination-avatar" style={{ background: member?.color ?? "#f0be4a" }}>{locked ? <LockKeyhole size={15} /> : member ? <UserRound size={15} /> : <UsersRound size={15} />}</span><div><strong>{member ? `Membro · ${member.name}` : "Todos · Patrimônio compartilhado"}</strong><small>{member ? "Participação individual" : locked ? "Definido pelo gestor" : "25% para cada membro"}</small></div></div><div className="division-destination-actions">{canPublishShared && onSaveShared ? <button className="button button-small button-ghost" onClick={(event) => { event.stopPropagation(); onSaveShared(); }} disabled={savingShared}><Save size={12} /> {savingShared ? "Salvando…" : sharedSaved ? "Salvo para membros" : "Salvar para membros"}</button> : null}{member && units.length > 0 && transfer && !locked ? <button className="button button-small button-ghost" onClick={(event) => { event.stopPropagation(); transfer.open(member.id); }} title={`Trocar todos os imóveis de ${member.name}`}><ArrowRightLeft size={12} /> Trocar imóveis</button> : null}{selectedUnitId && !locked && <button className="button button-small button-ghost" onClick={onSelectDestination}><Plus size={12} /> Adicionar</button>}</div></div><div className="division-destination-stats"><span><small>Unidades</small><strong>{unitCount}</strong></span><span><small>Patrimônio</small><strong>{brl(value)}</strong></span><span><small>Renda mensal</small><strong>{brl(rent)}</strong></span><span><small>Renda anual</small><strong>{brl(rent * 12)}</strong></span></div><div className="division-drop-list">{units.length ? (divisionMode === "building" ? groupUnitsByBuilding(units).map(([buildingId, buildingUnits]) => <AssignedDestinationCard key={buildingId} units={buildingUnits} divisionMode={divisionMode} locked={locked} onDragStart={onDragStart} onRemove={onRemove} />) : units.map((unit) => <AssignedDestinationCard key={unit.id} units={[unit]} divisionMode={divisionMode} locked={locked} onDragStart={onDragStart} onRemove={onRemove} />)) : <div className="division-drop-placeholder"><Download size={16} /><span>{divisionMode === "building" ? "Solte um imóvel aqui" : "Solte uma unidade aqui"}</span></div>}</div></div>{destination === "shared" && transfer && !locked ? <TransferDialog transfer={transfer} members={members} /> : null}</>;
}

function AssignedDestinationCard({ units, divisionMode, locked, onDragStart, onRemove }: { units: DivisionUnit[]; divisionMode: "unit" | "building"; locked: boolean; onDragStart: (event: React.DragEvent<HTMLDivElement>, unitId: string) => void; onRemove: (unitId: string) => void }) {
  const buildingValue = units.reduce((sum, unit) => sum + (unit.value ?? 0), 0);
  const buildingRent = units.reduce((sum, unit) => sum + unit.rent, 0);
  const unitIds = units.map((unit) => unit.id);
  const label = units[0]?.buildingName ?? "Imóvel";
  const remove = () => units.forEach((unit) => onRemove(unit.id));
  return <div className={`division-assigned-card ${locked ? "locked" : ""}`} draggable={!locked} onDragStart={locked ? undefined : (event) => { const ids = divisionMode === "building" ? unitIds : [unitIds[0]]; event.dataTransfer.setData("application/x-division-units", JSON.stringify(ids)); event.dataTransfer.setData("text/plain", JSON.stringify(ids)); if (divisionMode === "unit" && unitIds[0]) onDragStart(event, unitIds[0]); }}><>{locked ? <LockKeyhole size={13} /> : <GripVertical size={13} />}</><div><strong>{divisionMode === "building" ? label : units[0]?.code}</strong><small>{divisionMode === "building" ? `${units.reduce((sum, unit) => sum + unit.quantity, 0)} unidades · ${brl(buildingRent)}/mês` : `${units[0]?.buildingName} · ${units[0]?.type}`}</small></div><span>{divisionMode === "building" ? compactBrl(buildingValue) : units[0]?.value == null ? "—" : compactBrl(units[0].value)}</span>{!locked && <button className="icon-btn" onClick={(event) => { event.stopPropagation(); remove(); }} aria-label={`Remover ${label}`}><X size={13} /></button>}</div>;
}

function groupUnitsByBuilding(units: DivisionUnit[]) {
  const grouped = new Map<string, DivisionUnit[]>();
  for (const unit of units) grouped.set(unit.buildingId, [...(grouped.get(unit.buildingId) ?? []), unit]);
  return [...grouped.entries()];
}

function BalanceScore({ label, score, target, value }: { label: string; score: number | null; target: number; value: string }) {
  return <div className="division-balance-card"><div><span>{label}</span><small>Meta individual: {value}</small></div><strong className={scoreTone(score)}>{scoreLabel(score)}</strong><div className="division-progress"><span className={scoreTone(score)} style={{ width: `${score ?? 0}%` }} /></div><small>{target > 0 ? "Comparação com 25% do total conhecido." : "Cadastre valores para gerar o indicador."}</small></div>;
}

function ChartPanel({ title, subtitle, data, dataKey, valueKey }: { title: string; subtitle: string; data: Array<{ name: string; share: number; amount?: number; rent?: number; color: string }>; dataKey: "share"; valueKey: "amount" | "rent" }) {
  return <div className="panel division-chart-panel"><div className="panel-heading"><div><h2>{title}</h2><p>{subtitle}</p></div><span className="chart-reference">Meta 25%</span></div><div className="division-chart"><ResponsiveContainer width="100%" height={235}><BarChart layout="vertical" data={data} margin={{ top: 8, right: 20, left: 4, bottom: 8 }}><CartesianGrid stroke="rgba(176,196,219,.1)" horizontal={false} /><XAxis type="number" domain={[0, 100]} tickFormatter={(value) => `${value}%`} tick={{ fill: "#8490a5", fontSize: 10 }} axisLine={false} tickLine={false} /><YAxis type="category" dataKey="name" width={55} tick={{ fill: "#edf3fb", fontSize: 11 }} axisLine={false} tickLine={false} /><Tooltip cursor={{ fill: "rgba(128,226,176,.05)" }} content={chartTooltip} /><ReferenceLine x={25} stroke="#80e2b0" strokeDasharray="4 4" label={{ value: "25%", position: "top", fill: "#80e2b0", fontSize: 10 }} /><Bar dataKey={dataKey} radius={[0, 5, 5, 0]} barSize={22}>{data.map((item) => <Cell key={item.name} fill={item.color} />)}</Bar></BarChart></ResponsiveContainer></div><div className="chart-values">{data.map((item) => <span key={item.name}><i style={{ background: item.color }} />{item.name}: {brl(item[valueKey] ?? 0)}</span>)}</div></div>;
}

function SuggestionPreview({ label, metrics }: { label: string; metrics: DivisionMetrics }) {
  return <div className="suggestion-preview-card"><span>{label}</span><strong>{scoreLabel(metrics.consolidatedBalance)}</strong><small>Patrimônio {scoreLabel(metrics.propertyBalance)} · Renda {scoreLabel(metrics.incomeBalance)}</small></div>;
}
