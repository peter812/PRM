import { formatPersonName, personInitials, personSearchText } from "@shared/person-name";
import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import ForceGraph3D from "@/lib/force-graph-3d";
import { Button } from "@/components/ui/button";
import { Menu, X, Users, ChevronDown, ChevronRight } from "lucide-react";
import { useLocation } from "wouter";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { GraphInfoPanel } from "@/components/graph-info-panel";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { apiRequest } from "@/lib/queryClient";
import type { PersonGraphData } from "@shared/schema";
import * as THREE from "three";
import { Slider } from "@/components/ui/slider";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { getInitialGraphSettings } from "@/lib/social-graph-defaults";
import { GraphResourceCache, applyRendererPerfSettings } from "@/lib/graph-three-resources";

interface GraphNode {
  id: string;
  name: string;
  type: "person" | "group";
  color?: string;
  val?: number;
  isCenter?: boolean;
  isCrowd?: boolean;
}

interface GraphLink {
  source: string | { id: string };
  target: string | { id: string };
  type: "relationship" | "group-member";
  color?: string;
}

interface PositionedNode {
  id: string;
  x?: number;
  y?: number;
  z?: number;
}

interface ForceGraphInstance {
  graphData: {
    (data: { nodes: GraphNode[]; links: GraphLink[] }): ForceGraphInstance;
    (): { nodes: PositionedNode[]; links: GraphLink[] };
  };
  backgroundColor: (c: string) => ForceGraphInstance;
  nodeLabel: (key: string) => ForceGraphInstance;
  nodeColor: (key: string) => ForceGraphInstance;
  nodeVal: (key: string) => ForceGraphInstance;
  nodeThreeObject: (cb: (node: any) => THREE.Object3D) => ForceGraphInstance;
  scene: () => THREE.Scene;
  linkColor: (c: any) => ForceGraphInstance;
  linkOpacity: (n: number) => ForceGraphInstance;
  linkWidth: (w: any) => ForceGraphInstance;
  enableNodeDrag: (b: boolean) => ForceGraphInstance;
  enableNavigationControls: (b: boolean) => ForceGraphInstance;
  showNavInfo: (b: boolean) => ForceGraphInstance;
  onNodeClick: (cb: (node: GraphNode) => void) => ForceGraphInstance;
  onNodeHover: (cb: (node: GraphNode | null) => void) => ForceGraphInstance;
  d3AlphaDecay: (n: number) => ForceGraphInstance;
  d3VelocityDecay: (n: number) => ForceGraphInstance;
  warmupTicks: (n: number) => ForceGraphInstance;
  cooldownTime: (n: number) => ForceGraphInstance;
  cameraPosition: (
    pos: { x: number; y: number; z: number },
    look: { x: number; y: number; z: number },
    ms: number
  ) => ForceGraphInstance;
  zoomToFit: (ms: number, padding: number) => ForceGraphInstance;
  _destructor: () => void;
}

interface PersonGraphViewProps {
  viewMode: "person" | "social";
  setViewMode: (v: "person" | "social", selected?: string | null) => void;
  selectedPersonId: string | null;
  setSelectedPersonId: (id: string | null) => void;
}

function getLinkEndpointId(endpoint: string | { id: string }): string {
  return typeof endpoint === "string" ? endpoint : endpoint.id;
}

export default function PersonGraphView({
  viewMode,
  setViewMode,
  selectedPersonId,
  setSelectedPersonId,
}: PersonGraphViewProps) {
  const graphRef = useRef<HTMLDivElement>(null);
  const fgRef = useRef<ForceGraphInstance | null>(null);
  const [, navigate] = useLocation();

  const initParams = new URLSearchParams(window.location.search);
  const [showGroups, setShowGroups] = useState(() => initParams.get("showGroups") !== "false");
  const [hideOrphans, setHideOrphans] = useState(() => initParams.get("hideOrphans") !== "false");
  const [anonymizePeople, setAnonymizePeople] = useState(() => initParams.get("anonymize") === "true");
  const [highlightedPersonId, setHighlightedPersonId] = useState<string | null>(
    () => initParams.get("highlightPerson") || initParams.get("selected") || initParams.get("highlight")
  );
  const [highlightedGroupId, setHighlightedGroupId] = useState<string | null>(
    () => initParams.get("highlightGroup") || initParams.get("groupId")
  );

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (highlightedGroupId) {
      params.set("highlightGroup", highlightedGroupId);
    } else {
      params.delete("highlightGroup");
      params.delete("groupId");
    }
    const newQs = params.toString();
    const newUrl = `${window.location.pathname}${newQs ? `?${newQs}` : ""}`;
    if (window.location.pathname + window.location.search !== newUrl) {
      window.history.replaceState(null, "", newUrl);
    }
  }, [highlightedGroupId]);
  const [isOptionsOpen, setIsOptionsOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [showCrowds, setShowCrowds] = useState(true);
  const [crowdsSectionOpen, setCrowdsSectionOpen] = useState(false);
  const [crowdColorScheme, setCrowdColorScheme] = useState<"pastel" | "emerald" | "amber" | "sky">("pastel");
  const [crowdSphereOpacity, setCrowdSphereOpacity] = useState(0.15);
  const crowdSphereMeshesMapRef = useRef<Map<string, THREE.Mesh>>(new Map());
  const updateBoundingSphereRef = useRef<() => void>(() => {});
  // Shared geometry/material pool — see graph-three-resources for why a fresh
  // geometry and material per node is what caps these scenes.
  const resourcesRef = useRef<GraphResourceCache | null>(null);
  // Rendering quality comes from the persisted Social Graph defaults so both
  // 3D views honour one set of performance settings.
  const perfSettings = useRef(getInitialGraphSettings()).current;

  const { data: graphData } = useQuery<PersonGraphData>({
    queryKey: ["/api/social-graph", "person"],
    queryFn: async () => {
      const res = await apiRequest("POST", "/api/social-graph", { view: "person" });
      return res.json();
    },
  });

  const { data: meData } = useQuery<{ id: string }>({
    queryKey: ["/api/me"],
    select: (data) => ({ id: data.id }),
  });

  const allPeople = graphData?.people || [];
  const groups = graphData?.groups || [];
  const relationships = graphData?.relationships || [];

  // Index membership once instead of scanning every relationship and every
  // group's member array for each person. Keyed on graphData because the
  // destructured arrays above are fresh objects on every render.
  const attachedPersonIds = useMemo(() => {
    const ids = new Set<string>();
    for (const rel of relationships) {
      ids.add(rel.fromPersonId);
      ids.add(rel.toPersonId);
    }
    for (const group of groups) {
      for (const memberId of group.members) ids.add(memberId);
    }
    return ids;
  }, [graphData]);

  const people = useMemo(
    () => (hideOrphans ? allPeople.filter((person) => attachedPersonIds.has(person.id)) : allPeople),
    [hideOrphans, graphData, attachedPersonIds],
  );

  const visiblePersonIds = useMemo(() => new Set(people.map((p) => p.id)), [people]);

  // Person id -> the social account ids they own, so crowd membership tests
  // stop being a linear scan over every person on every simulation tick.
  const crowdAccountOwnerIds = useMemo(() => {
    const byAccountId = new Map<string, string>();
    for (const p of allPeople) {
      for (const brief of p.socialAccountBriefs || []) byAccountId.set(brief.id, p.id);
    }
    return byAccountId;
  }, [graphData]);

  const selectedPerson = selectedPersonId
    ? allPeople.find((p) => p.id === selectedPersonId)
    : null;

  useEffect(() => {
    if (!graphRef.current) return;
    if (!people.length) return;

    if (!resourcesRef.current) resourcesRef.current = new GraphResourceCache();

    const isAllCrowds = highlightedGroupId === "all";
    const activeGroups = isAllCrowds
      ? groups
      : (highlightedGroupId ? groups.filter((g) => g.id === highlightedGroupId) : []);

    const centerOwnerIds = new Set<string>();
    activeGroups.forEach((g) => {
      if (g.centerAccountId) {
        const ownerId = allPeople.find((p) => p.socialAccountBriefs?.some((sa) => sa.id === g.centerAccountId))?.id;
        if (ownerId) centerOwnerIds.add(ownerId);
      }
    });

    const crowdColorMap = {
      pastel: "#a7f3d0",
      emerald: "#10b981",
      amber: "#f59e0b",
      sky: "#0ea5e9",
    };
    const crowdColor = crowdColorMap[crowdColorScheme];

    let nodes: GraphNode[] = [
      ...people.map((p) => {
        const isCenter = centerOwnerIds.has(p.id);
        const matchingMemberGroup = activeGroups.find((g) => g.members?.includes(p.id));
        const isMember = !!matchingMemberGroup;

        const matchingCrowdGroup = activeGroups.find((g) => {
          const isPersonMode = g.crowdMode === "person_profiles";
          return isPersonMode
            ? (g.crowdMembers?.includes(p.id) || false)
            : (p.socialAccountBriefs?.some((sa) => g.crowdMembers?.includes(sa.id)) || false);
        });
        const isCrowd = !!matchingCrowdGroup;

        let color = p.id === selectedPersonId ? "#ef4444" : "#6366f1";
        if (activeGroups.length > 0) {
          if (isMember) {
            color = matchingMemberGroup?.color || "#8b5cf6";
          } else if (isCenter) {
            color = "#ec4899";
          } else if (isCrowd && showCrowds) {
            color = isAllCrowds ? (matchingCrowdGroup?.color || crowdColor) : crowdColor;
          }
        }

        return {
          id: p.id,
          name: anonymizePeople && p.id !== meData?.id
            ? "Anonymous"
            : formatPersonName(p),
          type: "person" as const,
          color,
          val: isCenter ? 15 : (isMember ? 12 : (isCrowd && showCrowds ? 8 : 10)),
          isCenter,
          isCrowd: isCrowd && showCrowds,
        };
      }),
    ];

    if (showGroups) {
      groups.forEach((g) => {
        nodes.push({
          id: `group-${g.id}`,
          name: g.name,
          type: "group" as const,
          color: g.color || "#8b5cf6",
          val: 15,
        });
      });
    }

    let links: GraphLink[] = [
      ...relationships.map((r) => ({
        source: r.fromPersonId,
        target: r.toPersonId,
        type: "relationship" as const,
        color: r.typeColor || "#6b7280",
      })),
    ];

    if (showGroups) {
      groups.forEach((g) => {
        const isHighlight = isAllCrowds || highlightedGroupId === g.id;
        
        g.members.forEach((memberId) => {
          if (visiblePersonIds.has(memberId)) {
            links.push({
              source: `group-${g.id}`,
              target: memberId,
              type: "group-member" as const,
              color: g.color || "#8b5cf6",
            });
          }
        });

        if (isHighlight && showCrowds && g.crowdMembers) {
          const isPersonMode = g.crowdMode === "person_profiles";
          const linkColor = isAllCrowds ? (g.color || crowdColor) : crowdColor;
          if (isPersonMode) {
            g.crowdMembers.forEach((crowdId) => {
              if (visiblePersonIds.has(crowdId)) {
                links.push({
                  source: `group-${g.id}`,
                  target: crowdId,
                  type: "group-member" as const,
                  color: linkColor,
                });
              }
            });
          } else {
            people.forEach((p) => {
              const hasLinkedCrowdAccount = p.socialAccountBriefs?.some((sa) => g.crowdMembers?.includes(sa.id));
              if (hasLinkedCrowdAccount) {
                links.push({
                  source: `group-${g.id}`,
                  target: p.id,
                  type: "group-member" as const,
                  color: linkColor,
                });
              }
            });
          }
        }
      });
    }

    if (highlightedPersonId) {
      const connectedPersonIds = new Set<string>([highlightedPersonId]);

      relationships.forEach((rel) => {
        if (rel.fromPersonId === highlightedPersonId) {
          connectedPersonIds.add(rel.toPersonId);
        } else if (rel.toPersonId === highlightedPersonId) {
          connectedPersonIds.add(rel.fromPersonId);
        }
      });

      const userGroupIds = new Set<string>();
      groups.forEach((g) => {
        if (g.members.includes(highlightedPersonId)) {
          userGroupIds.add(`group-${g.id}`);
        }
      });

      nodes = nodes.filter((node) => {
        if (node.type === "person") {
          return connectedPersonIds.has(node.id);
        } else {
          return userGroupIds.has(node.id);
        }
      });

      links = links.filter((link) => {
        const sourceId = getLinkEndpointId(link.source);
        const targetId = getLinkEndpointId(link.target);

        if (link.type === "relationship") {
          return connectedPersonIds.has(sourceId) && connectedPersonIds.has(targetId);
        } else {
          return userGroupIds.has(sourceId) && connectedPersonIds.has(targetId);
        }
      });
    }

    if (highlightedGroupId && highlightedGroupId !== "all" && !highlightedPersonId) {
      const group = groups.find((g) => g.id === highlightedGroupId);
      if (group) {
        const centerOwnerId = group.centerAccountId
          ? allPeople.find(p => p.socialAccountBriefs?.some(sa => sa.id === group.centerAccountId))?.id
          : null;
        const memberIds = new Set<string>(group.members);
        const isPersonMode = group.crowdMode === "person_profiles";
        const crowdPersonIds = new Set<string>();
        if (group.crowdMembers) {
          if (isPersonMode) {
            group.crowdMembers.forEach((id) => crowdPersonIds.add(id));
          } else {
            people.forEach((p) => {
              if (p.socialAccountBriefs?.some((sa) => group.crowdMembers?.includes(sa.id))) {
                crowdPersonIds.add(p.id);
              }
            });
          }
        }
        const crowdIds = crowdPersonIds;
        const groupNodeId = `group-${group.id}`;

        nodes = nodes.filter((node) => {
          if (node.type === "group") return node.id === groupNodeId;
          return memberIds.has(node.id) || (crowdIds.has(node.id) && showCrowds) || node.id === centerOwnerId;
        });

        links = links.filter((link) => {
          const sourceId = getLinkEndpointId(link.source);
          const targetId = getLinkEndpointId(link.target);

          if (link.type === "group-member") {
            return sourceId === groupNodeId && (memberIds.has(targetId) || (crowdIds.has(targetId) && showCrowds));
          }
          return (memberIds.has(sourceId) || (crowdIds.has(sourceId) && showCrowds) || sourceId === centerOwnerId) &&
                 (memberIds.has(targetId) || (crowdIds.has(targetId) && showCrowds) || targetId === centerOwnerId);
        });
      }
    }

    const validNodeIds = new Set(nodes.map((n) => n.id));
    const validLinks = links.filter((link) => {
      const sourceId = getLinkEndpointId(link.source);
      const targetId = getLinkEndpointId(link.target);
      return validNodeIds.has(sourceId) && validNodeIds.has(targetId);
    });

    const gData = { nodes, links: validLinks };

    const styles = getComputedStyle(document.documentElement);
    const backgroundHSL = styles.getPropertyValue("--background").trim();
    const values = backgroundHSL.split(" ").map((v) => parseFloat(v));
    const bgColor = `hsl(${values[0]}, ${values[1]}%, ${values[2]}%)`;

    // Crowd membership per group, resolved once per rebuild rather than
    // re-derived on every simulation tick.
    const crowdPersonIdsByGroup = new Map<string, Set<string>>();
    for (const g of activeGroups) {
      const ids = new Set<string>();
      const isPersonMode = g.crowdMode === "person_profiles";
      for (const memberId of g.crowdMembers || []) {
        const personId = isPersonMode ? memberId : crowdAccountOwnerIds.get(memberId);
        if (personId && visiblePersonIds.has(personId)) ids.add(personId);
      }
      crowdPersonIdsByGroup.set(g.id, ids);
    }

    const updateBoundingSphere = () => {
      const fg = fgRef.current;
      if (!fg || !showCrowds || activeGroups.length === 0) {
        crowdSphereMeshesMapRef.current.forEach((mesh) => {
          if (fg) fg.scene().remove(mesh);
          (mesh.material as THREE.Material)?.dispose();
        });
        crowdSphereMeshesMapRef.current.clear();
        return;
      }

      const graphNodes = fg.graphData().nodes as any[];
      const activeGroupIds = new Set(activeGroups.map((g) => g.id));

      // Remove meshes for inactive groups
      crowdSphereMeshesMapRef.current.forEach((mesh, gId) => {
        if (!activeGroupIds.has(gId)) {
          fg.scene().remove(mesh);
          (mesh.material as THREE.Material)?.dispose();
          crowdSphereMeshesMapRef.current.delete(gId);
        }
      });

      activeGroups.forEach((g) => {
        const crowdMembers = g.crowdMembers;
        if (!crowdMembers || crowdMembers.length === 0) {
          const existing = crowdSphereMeshesMapRef.current.get(g.id);
          if (existing) {
            fg.scene().remove(existing);
            (existing.material as THREE.Material)?.dispose();
            crowdSphereMeshesMapRef.current.delete(g.id);
          }
          return;
        }

        // Resolve crowd membership through prebuilt sets: the previous version
        // ran a linear `people.find` plus an `includes` per node, per group,
        // per tick.
        const crowdPersonIds = crowdPersonIdsByGroup.get(g.id);
        const crowdNodes = graphNodes.filter((n) => {
          if (!n || typeof n.x !== "number" || typeof n.y !== "number" || typeof n.z !== "number") return false;
          return crowdPersonIds?.has(n.id) ?? false;
        });

        if (crowdNodes.length === 0) {
          const existing = crowdSphereMeshesMapRef.current.get(g.id);
          if (existing) {
            fg.scene().remove(existing);
            (existing.material as THREE.Material)?.dispose();
            crowdSphereMeshesMapRef.current.delete(g.id);
          }
          return;
        }

        let sumX = 0, sumY = 0, sumZ = 0;
        for (const n of crowdNodes) {
          sumX += n.x;
          sumY += n.y;
          sumZ += n.z;
        }
        const centroidX = sumX / crowdNodes.length;
        const centroidY = sumY / crowdNodes.length;
        const centroidZ = sumZ / crowdNodes.length;

        const distances = crowdNodes.map((n) => {
          const dx = n.x - centroidX;
          const dy = n.y - centroidY;
          const dz = n.z - centroidZ;
          return Math.sqrt(dx * dx + dy * dy + dz * dz);
        });
        distances.sort((a, b) => a - b);
        const percentileIndex = Math.min(distances.length - 1, Math.floor(distances.length * 0.9));
        const radius = Math.max(15, distances[percentileIndex] || 15);
        const sphereColor = isAllCrowds ? (g.color || crowdColor) : crowdColor;

        let mesh = crowdSphereMeshesMapRef.current.get(g.id);
        if (!mesh) {
          // Geometry is shared; the material stays per-group because colour and
          // opacity are mutated below.
          const geom = resourcesRef.current!.sphereGeometry(1, 32);
          const mat = new THREE.MeshBasicMaterial({
            color: sphereColor,
            transparent: true,
            opacity: crowdSphereOpacity,
            wireframe: true,
          });
          mesh = new THREE.Mesh(geom, mat);
          fg.scene().add(mesh);
          crowdSphereMeshesMapRef.current.set(g.id, mesh);
        }

        mesh.position.set(centroidX, centroidY, centroidZ);
        mesh.scale.set(radius, radius, radius);
        (mesh.material as THREE.MeshBasicMaterial).color.set(sphereColor);
        (mesh.material as THREE.MeshBasicMaterial).opacity = crowdSphereOpacity;
      });
    };

    updateBoundingSphereRef.current = updateBoundingSphere;

    if (!fgRef.current) {
      const factory = ForceGraph3D as unknown as (
        opts: { controlType: string; rendererConfig: Record<string, unknown> }
      ) => (el: HTMLElement) => ForceGraphInstance;
      const fg = factory({
        controlType: "orbit",
        rendererConfig: {
          antialias: perfSettings.antialias,
          alpha: true,
          powerPreference: "high-performance",
        },
      })(graphRef.current);

      applyRendererPerfSettings((fg as any).renderer?.(), perfSettings.maxPixelRatio);

      fg
        .graphData(gData)
        .backgroundColor(bgColor)
        .nodeLabel("name")
        .nodeThreeObject((node: any) => {
          const resources = resourcesRef.current;
          if (!node || !resources) return new THREE.Object3D();
          const segments = perfSettings.nodeSegments;
          if (node.isCenter) {
            const groupMesh = new THREE.Group();
            groupMesh.add(new THREE.Mesh(
              resources.sphereGeometry(6, segments),
              resources.basicMaterial(node.color || "#ec4899", { opacity: 0.5 }),
            ));
            groupMesh.add(new THREE.Mesh(
              resources.ringGeometry(7, 8, 32),
              resources.basicMaterial(node.color || "#ec4899", { doubleSided: true }),
            ));
            return groupMesh;
          }

          return new THREE.Mesh(
            resources.sphereGeometry(node.type === "group" ? 8 : 4, segments),
            resources.nodeMaterial(node.color || "#6366f1", !!node.isCrowd),
          );
        })
        .nodeVal("val")
        .linkColor((link: any) => link.color || "#6b7280")
        .linkOpacity(0.6)
        .linkWidth((link: any) => link.color === crowdColor ? 1 : 2)
        .enableNodeDrag(true)
        .enableNavigationControls(true)
        .showNavInfo(false)
        .onNodeClick((node) => {
          if (node.type === "person") {
            setSelectedPersonId(node.id);
          } else if (node.type === "group") {
            const groupId = node.id.replace("group-", "");
            navigate(`/group/${groupId}?from=social-graph-3d`);
          }
        })
        .onNodeHover((node) => {
          if (graphRef.current) {
            graphRef.current.style.cursor = node ? "pointer" : "default";
          }
        })
        .d3AlphaDecay(0.01)
        .d3VelocityDecay(0.3)
        .warmupTicks(100)
        .cooldownTime(15000);

      // The spheres only need to track the layout loosely, so recompute on
      // every third tick and once more when the engine settles.
      let tick = 0;
      (fg as any).onEngineTick(() => {
        if (++tick % 3 === 0) updateBoundingSphereRef.current();
      });
      (fg as any).onEngineStop(() => updateBoundingSphereRef.current());

      fgRef.current = fg;
    } else {
      fgRef.current.graphData(gData);
      setTimeout(() => updateBoundingSphereRef.current(), 100);
    }
  }, [
    people,
    visiblePersonIds,
    crowdAccountOwnerIds,
    groups,
    relationships,
    navigate,
    showGroups,
    highlightedPersonId,
    highlightedGroupId,
    anonymizePeople,
    meData?.id,
    setSelectedPersonId,
    showCrowds,
    crowdColorScheme,
  ]);

  // Clean up WebGL renderer and shared Three.js resources only on component unmount
  useEffect(() => {
    return () => {
      if (fgRef.current) {
        crowdSphereMeshesMapRef.current.forEach((mesh) => {
          fgRef.current?.scene().remove(mesh);
          mesh.geometry?.dispose();
          (mesh.material as THREE.Material)?.dispose();
        });
        crowdSphereMeshesMapRef.current.clear();
        fgRef.current._destructor();
        fgRef.current = null;
      }
      resourcesRef.current?.dispose();
      resourcesRef.current = null;
    };
  }, []);

  useEffect(() => {
    crowdSphereMeshesMapRef.current.forEach((mesh) => {
      if (mesh.material) {
        (mesh.material as THREE.MeshBasicMaterial).opacity = crowdSphereOpacity;
      }
    });
  }, [crowdSphereOpacity]);

  // Re-center camera on the currently selected person whenever it changes
  // (e.g. via cross-view chip navigation, URL deep-links, or popstate).
  // Retries briefly while the layout is still settling so the focus also
  // works on first mount.
  useEffect(() => {
    if (!selectedPersonId || !people.length) return;
    let cancelled = false;
    let attempts = 0;
    const tryFocus = () => {
      if (cancelled || !fgRef.current) return;
      const nodes = fgRef.current.graphData().nodes;
      const target = nodes.find((n) => n && n.id === selectedPersonId);
      if (!target || typeof target.x !== 'number' || typeof target.y !== 'number' || typeof target.z !== 'number' || Number.isNaN(target.x) || Number.isNaN(target.y) || Number.isNaN(target.z)) {
        if (attempts++ < 30) setTimeout(tryFocus, 100);
        return;
      }
      const tx = target.x;
      const ty = target.y;
      const tz = target.z;
      const dist = 220;
      const distRatio = 1 + dist / Math.hypot(tx, ty, tz || 0.001);
      fgRef.current.cameraPosition(
        { x: tx * distRatio, y: ty * distRatio, z: tz * distRatio },
        { x: tx, y: ty, z: tz },
        900
      );
    };
    tryFocus();
    return () => { cancelled = true; };
  }, [selectedPersonId, people]);

  const handleResetCamera = () => {
    if (fgRef.current) {
      fgRef.current.cameraPosition(
        { x: 0, y: 0, z: 1000 },
        { x: 0, y: 0, z: 0 },
        1000
      );
    }
  };

  const handleZoomToFit = () => {
    if (fgRef.current) {
      fgRef.current.zoomToFit(1000, 50);
    }
  };

  const linkedSocialBriefs = selectedPerson?.socialAccountBriefs ?? [];

  return (
    <div className="h-full flex flex-col">
      <div className="flex items-center justify-between gap-2 px-4 py-3 border-b">
        <div>
          <h1
            className="text-sm md:text-2xl font-semibold flex items-center gap-2"
            data-testid="text-page-title"
          >
            Social Graph
            <span
              className="text-xs font-medium bg-secondary text-secondary-foreground px-2 py-0.5 rounded-full"
              data-testid="text-node-count"
            >
              {people.length}
            </span>
          </h1>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="ghost"
            size="icon"
            onClick={() => setIsOptionsOpen(!isOptionsOpen)}
            data-testid="button-settings"
          >
            <Menu className="h-5 w-5" />
          </Button>
        </div>
      </div>

      <div className="flex-1 relative overflow-hidden">
        {selectedPerson && (
          <GraphInfoPanel
            key={selectedPerson.id}
            testId="sidebar-person-info"
            imageUrl={selectedPerson.imageUrl}
            fallback={personInitials(selectedPerson)}
            title={formatPersonName(selectedPerson)}
            subtitle={selectedPerson.company}
            viewHref={`/person/${selectedPerson.id}`}
            onClose={() => setSelectedPersonId(null)}
          >
            <div className="p-4 space-y-4">
              <div className="hidden md:flex items-center justify-between">
                <h3 className="font-semibold text-sm">Person Info</h3>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={() => setSelectedPersonId(null)}
                  data-testid="button-close-sidebar"
                >
                  <X className="h-4 w-4" />
                </Button>
              </div>
              <div className="hidden md:flex flex-col items-center gap-3">
                <Avatar className="h-20 w-20">
                  {selectedPerson.imageUrl && (
                    <AvatarImage
                      src={selectedPerson.imageUrl}
                      alt={formatPersonName(selectedPerson)}
                    />
                  )}
                  <AvatarFallback className="text-lg">
                    {personInitials(selectedPerson)}
                  </AvatarFallback>
                </Avatar>
                <div className="text-center space-y-0.5">
                  <p className="font-medium" data-testid="text-sidebar-person-name">
                    {formatPersonName(selectedPerson)}
                  </p>
                  {selectedPerson.company && (
                    <p
                      className="text-sm text-muted-foreground"
                      data-testid="text-sidebar-person-company"
                    >
                      {selectedPerson.company}
                    </p>
                  )}
                </div>
              </div>

              {linkedSocialBriefs.length > 0 && (
                <div className="space-y-2">
                  <Label className="text-xs text-muted-foreground">Social Accounts</Label>
                  <div
                    className="flex flex-col gap-1"
                    data-testid="chips-linked-social-accounts"
                  >
                    {linkedSocialBriefs.map((acc) => (
                      <button
                        key={acc.id}
                        type="button"
                        onClick={() => setViewMode("social", acc.id)}
                        className="flex items-center gap-2 rounded-md border px-2 py-1 text-left hover-elevate"
                        data-testid={`chip-social-account-${acc.id}`}
                      >
                        <Avatar className="h-6 w-6">
                          {acc.imageUrl && (
                            <AvatarImage src={acc.imageUrl} alt={acc.username} />
                          )}
                          <AvatarFallback className="text-[10px]">
                            {acc.username.slice(0, 2).toUpperCase()}
                          </AvatarFallback>
                        </Avatar>
                        <span className="text-sm flex-1 truncate">@{acc.username}</span>
                        {acc.typeColor && (
                          <span
                            className="h-2 w-2 rounded-full shrink-0"
                            style={{ backgroundColor: acc.typeColor }}
                            data-testid={`dot-type-${acc.id}`}
                          />
                        )}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="pt-2 border-t">
                <Button
                  variant="outline"
                  className="w-full"
                  onClick={() =>
                    navigate(`/person/${selectedPerson.id}?from=social-graph-3d`)
                  }
                  data-testid="button-sidebar-view-profile"
                >
                  More
                </Button>
              </div>
            </div>
          </GraphInfoPanel>
        )}

        <div ref={graphRef} className="w-full h-full" data-testid="canvas-person-graph" />

        {isOptionsOpen && (
          <div className="absolute top-4 right-4 w-80 bg-background/80 backdrop-blur-sm border rounded-lg shadow-lg p-4 space-y-4 z-50">
            <div className="flex items-center justify-between">
              <h3 className="font-semibold">Graph Options</h3>
              <Button
                variant="ghost"
                size="icon"
                onClick={() => setIsOptionsOpen(false)}
                data-testid="button-close-options"
              >
                <X className="h-4 w-4" />
              </Button>
            </div>

            <div className="space-y-4">
              <div className="space-y-2">
                <Label>Highlight Person</Label>
                <div className="relative">
                  {highlightedPersonId && (
                    <Button
                      variant="ghost"
                      size="icon"
                      className="absolute left-0 top-0 h-full z-10 hover:bg-transparent"
                      onClick={(e) => {
                        e.stopPropagation();
                        setHighlightedPersonId(null);
                      }}
                      data-testid="button-clear-highlight"
                    >
                      <X className="h-4 w-4" />
                    </Button>
                  )}
                  <Popover open={searchOpen} onOpenChange={setSearchOpen}>
                    <PopoverTrigger asChild>
                      <Button
                        variant="outline"
                        className="w-full justify-start text-left font-normal"
                        style={{ paddingLeft: highlightedPersonId ? "2.5rem" : undefined }}
                        data-testid="button-person-search"
                      >
                        {(highlightedPersonId && formatPersonName(people.find((p) => p.id === highlightedPersonId)))
                          || "Select person..."}
                      </Button>
                    </PopoverTrigger>
                    <PopoverContent className="w-80 p-0" align="start">
                      <Command>
                        <CommandInput placeholder="Search people..." />
                        <CommandList>
                          <CommandEmpty>No person found.</CommandEmpty>
                          <CommandGroup>
                            {people
                              .filter((p) => p.id !== meData?.id)
                              .map((person) => (
                                <CommandItem
                                  key={person.id}
                                  value={`${personSearchText(person)}`}
                                  onSelect={() => {
                                    setHighlightedPersonId(person.id);
                                    setSearchOpen(false);
                                  }}
                                  data-testid={`option-person-${person.id}`}
                                >
                                  {formatPersonName(person)}
                                </CommandItem>
                              ))}
                          </CommandGroup>
                        </CommandList>
                      </Command>
                    </PopoverContent>
                  </Popover>
                </div>
              </div>

              <div className="flex items-center justify-between">
                <Label htmlFor="show-groups">Show Groups</Label>
                <Switch
                  id="show-groups"
                  checked={showGroups}
                  onCheckedChange={setShowGroups}
                  data-testid="switch-show-groups"
                />
              </div>

              <div className="flex items-center justify-between">
                <Label htmlFor="anonymize">Anonymize People</Label>
                <Switch
                  id="anonymize"
                  checked={anonymizePeople}
                  onCheckedChange={setAnonymizePeople}
                  data-testid="switch-anonymize"
                />
              </div>

              <div className="flex items-center justify-between">
                <Label htmlFor="hide-orphans">Hide Orphans</Label>
                <Switch
                  id="hide-orphans"
                  checked={hideOrphans}
                  onCheckedChange={setHideOrphans}
                  data-testid="switch-hide-orphans"
                />
              </div>

              <Collapsible
                open={crowdsSectionOpen}
                onOpenChange={setCrowdsSectionOpen}
                className="pt-4 border-t"
              >
                <CollapsibleTrigger asChild>
                  <button
                    type="button"
                    className="flex w-full items-center justify-between py-1 text-left cursor-pointer group"
                    data-testid="button-toggle-crowds-section"
                  >
                    <h4 className="font-semibold text-xs text-primary uppercase tracking-wider flex items-center gap-1.5">
                      <Users className="w-3.5 h-3.5" />
                      Crowds Settings
                    </h4>
                    {crowdsSectionOpen ? (
                      <ChevronDown className="w-4 h-4 text-muted-foreground group-hover:text-foreground transition-colors" />
                    ) : (
                      <ChevronRight className="w-4 h-4 text-muted-foreground group-hover:text-foreground transition-colors" />
                    )}
                  </button>
                </CollapsibleTrigger>
                <CollapsibleContent className="space-y-3 pt-3">
                  <div className="space-y-2">
                    <Label htmlFor="person-crowd-group-select" className="text-xs">Active Group</Label>
                    <Select
                      value={highlightedGroupId || "none"}
                      onValueChange={(val) => setHighlightedGroupId(val === "none" ? null : val)}
                    >
                      <SelectTrigger id="person-crowd-group-select" className="h-8" data-testid="select-crowd-group">
                        <SelectValue placeholder="Select group to visualize crowd..." />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="none">No group (Crowds inactive)</SelectItem>
                        <SelectItem value="all" className="font-semibold text-primary">All Groups (Show all crowds)</SelectItem>
                        {groups.map((g) => (
                          <SelectItem key={g.id} value={g.id}>
                            {g.name} {g.crowdMembers && g.crowdMembers.length > 0 ? `(${g.crowdMembers.length} in crowd)` : ""}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>

                  {highlightedGroupId === "all" ? (() => {
                    const groupsWithCrowds = groups.filter((g) => g.crowdMembers && g.crowdMembers.length > 0);
                    const totalCrowdMembers = groupsWithCrowds.reduce((sum, g) => sum + (g.crowdMembers?.length || 0), 0);
                    return (
                      <div className="text-xs text-muted-foreground bg-muted p-2 rounded flex justify-between items-center">
                        <span>Active crowds: <strong>{groupsWithCrowds.length} groups</strong></span>
                        <span>Total members: <strong>{totalCrowdMembers}</strong></span>
                      </div>
                    );
                  })() : highlightedGroupId ? (() => {
                    const selectedGroup = groups.find((g) => g.id === highlightedGroupId);
                    if (!selectedGroup) return null;
                    if (!selectedGroup.centerAccountId) {
                      return (
                        <div className="text-xs text-amber-600 dark:text-amber-400 bg-amber-500/10 p-2 rounded">
                          This group has no Center Account configured.
                        </div>
                      );
                    }
                    if (!selectedGroup.crowdMembers || selectedGroup.crowdMembers.length === 0) {
                      return (
                        <div className="text-xs text-muted-foreground bg-muted p-2 rounded flex flex-col gap-1">
                          <span>No crowd members found for this group.</span>
                          <a
                            href={`/group/${selectedGroup.id}`}
                            className="text-primary hover:underline font-medium inline-block"
                          >
                            Configure or calculate on group page &rarr;
                          </a>
                        </div>
                      );
                    }
                    return (
                      <div className="text-xs text-muted-foreground bg-muted p-2 rounded flex justify-between items-center">
                        <span>Crowd members: <strong>{selectedGroup.crowdMembers.length}</strong></span>
                        {selectedGroup.crowdLastCalculatedAt && (
                          <span>{new Date(selectedGroup.crowdLastCalculatedAt).toLocaleDateString()}</span>
                        )}
                      </div>
                    );
                  })() : (
                    <p className="text-xs text-muted-foreground">
                      Select a group or &quot;All Groups&quot; to display crowd members and 3D bounding clouds.
                    </p>
                  )}

                  <div className="flex items-center justify-between">
                    <Label htmlFor="show-crowds" className="text-sm">Show Crowds</Label>
                    <Switch
                      id="show-crowds"
                      checked={showCrowds}
                      onCheckedChange={setShowCrowds}
                      data-testid="switch-show-crowds"
                    />
                  </div>
                  {showCrowds && (
                    <>
                      <div className="space-y-2">
                        <Label htmlFor="crowd-color-scheme" className="text-xs">Crowd Color</Label>
                        <Select value={crowdColorScheme} onValueChange={(val: any) => setCrowdColorScheme(val)}>
                          <SelectTrigger id="crowd-color-scheme" className="h-8">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="pastel">Pastel Green</SelectItem>
                            <SelectItem value="emerald">Emerald</SelectItem>
                            <SelectItem value="amber">Amber</SelectItem>
                            <SelectItem value="sky">Sky Blue</SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div className="space-y-2">
                        <div className="flex justify-between text-xs">
                          <Label>Crowd Sphere Opacity</Label>
                          <span className="font-mono">{Math.round(crowdSphereOpacity * 100)}%</span>
                        </div>
                        <Slider
                          min={0}
                          max={100}
                          step={1}
                          value={[Math.round(crowdSphereOpacity * 100)]}
                          onValueChange={(val) => setCrowdSphereOpacity(val[0] / 100)}
                          data-testid="slider-crowd-sphere-opacity"
                        />
                      </div>
                    </>
                  )}
                </CollapsibleContent>
              </Collapsible>

              <div className="pt-4 border-t space-y-2">
                <Button
                  variant="outline"
                  className="w-full"
                  onClick={handleResetCamera}
                  data-testid="button-reset-camera"
                >
                  Reset Camera
                </Button>
                <Button
                  variant="outline"
                  className="w-full"
                  onClick={handleZoomToFit}
                  data-testid="button-zoom-fit"
                >
                  Zoom to Fit
                </Button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
