// What the demo plant contains: a fictional plant for trying LineKeeper Up without real data.
// Pure data: the seeder (`seed.ts`) turns it into instance-signed ops with a seeded random history.
//
// Line 1 is RCF-100, a fictional rotary cup filler-sealer with a servo-indexed rotor: stations,
// lifts, fillers, two sealing stations with their heater zones, the band rewind, the exit, the
// safety circuit. Its faults are the usual ones for such a machine: a lift or sealer that does not
// reach its position, heater zones too cold or too hot, low air pressure, doors open, cups stuck or
// missing, low product level, the rotor not indexing or homing. Everything around it is synthetic.

export const DEMO_ORG_NAME = "Riverside Foods (demo)";

export const DEMO_SITE = {
  name: "Riverside plant",
  code: "RIV",
  timezone: "America/Los_Angeles",
  locale: "en-US",
  currency: "USD",
} as const;

export type DemoRole = "admin" | "manager" | "technician" | "operator";

export interface DemoPerson {
  key: string;
  name: string;
  email: string | null;
  role: DemoRole;
  /** The language the person reads (`/report` and Telegram texts, requests they type). */
  locale: "en" | "es";
}

export const DEMO_PEOPLE: readonly DemoPerson[] = [
  {
    key: "admin",
    name: "Alex Admin",
    email: "admin@riverside.example",
    role: "admin",
    locale: "en",
  },
  {
    key: "manager",
    name: "Maria Lopez",
    email: "maria@riverside.example",
    role: "manager",
    locale: "en",
  },
  {
    key: "tech_tom",
    name: "Tom Becker",
    email: "tom@riverside.example",
    role: "technician",
    locale: "en",
  },
  {
    key: "tech_luis",
    name: "Luis Herrera",
    email: "luis@riverside.example",
    role: "technician",
    locale: "es",
  },
  {
    key: "tech_kim",
    name: "Kim Nguyen",
    email: "kim@riverside.example",
    role: "technician",
    locale: "en",
  },
  { key: "op_ana", name: "Ana Morales", email: null, role: "operator", locale: "es" },
  { key: "op_jose", name: "José Ramírez", email: null, role: "operator", locale: "es" },
  { key: "op_emily", name: "Emily Carter", email: null, role: "operator", locale: "en" },
  { key: "op_rosa", name: "Rosa Díaz", email: null, role: "operator", locale: "es" },
];

export interface DemoLocation {
  key: string;
  name: string;
  code: string;
  parent: string | null;
}

export const DEMO_LOCATIONS: readonly DemoLocation[] = [
  { key: "plant", name: "Plant", code: "PLANT", parent: null },
  { key: "hall_a", name: "Hall A", code: "HA", parent: "plant" },
  { key: "line1", name: "Line 1 — cups", code: "L1", parent: "hall_a" },
  { key: "line2", name: "Line 2 — trays", code: "L2", parent: "hall_a" },
  { key: "line3", name: "Line 3 — end of line", code: "L3", parent: "hall_a" },
  { key: "utilities", name: "Utilities", code: "UT", parent: "plant" },
  { key: "compressor_room", name: "Compressor room", code: "UT-CR", parent: "utilities" },
  { key: "boiler_room", name: "Boiler room", code: "UT-BR", parent: "utilities" },
  { key: "warehouse", name: "Warehouse", code: "WH", parent: "plant" },
  { key: "docks", name: "Loading docks", code: "WH-D", parent: "warehouse" },
  { key: "workshop", name: "Workshop", code: "WS", parent: "plant" },
  { key: "roof", name: "Roof", code: "RF", parent: "plant" },
];

/** Asset categories (contracts §28, `applies_to: asset`). */
export const DEMO_ASSET_CATEGORIES = [
  { key: "packaging", name: "Packaging machines" },
  { key: "conveying", name: "Conveying" },
  { key: "controls", name: "Controls and electrical" },
  { key: "safety", name: "Safety devices" },
  { key: "utilities", name: "Utilities" },
  { key: "handling", name: "Material handling" },
  { key: "tools", name: "Workshop tools" },
  { key: "facility", name: "Building and facility" },
] as const;

/** Work-order categories (contracts §28, `applies_to: work_order`). */
export const DEMO_WO_CATEGORIES = [
  { key: "mechanical", name: "Mechanical" },
  { key: "electrical", name: "Electrical" },
  { key: "pneumatic", name: "Pneumatic" },
  { key: "cleaning", name: "Cleaning and hygiene" },
  { key: "safety", name: "Safety" },
] as const;

export type DemoAssetCategory = (typeof DEMO_ASSET_CATEGORIES)[number]["key"];
export type DemoWoCategory = (typeof DEMO_WO_CATEGORIES)[number]["key"];

export interface DemoAsset {
  key: string;
  name: string;
  kind: "machine" | "sub_assembly" | "position";
  location: string;
  parent: string | null;
  category: DemoAssetCategory;
  criticality: "low" | "medium" | "high";
  manufacturer?: string;
  model?: string;
  serial?: string;
}

/** The owner's machine and its parts (Line 1). */
const RCF100: readonly DemoAsset[] = [
  {
    key: "rcf100",
    name: "Rotary cup filler-sealer RCF-100",
    kind: "machine",
    location: "line1",
    parent: null,
    category: "packaging",
    criticality: "high",
    manufacturer: "Custom build",
    model: "RCF-100",
    serial: "RCF-100",
  },
  {
    key: "pl_cabinet",
    name: "Control cabinet",
    kind: "sub_assembly",
    location: "line1",
    parent: "rcf100",
    category: "controls",
    criticality: "high",
    manufacturer: "Allen-Bradley",
    model: "CompactLogix 1769-L16ER",
  },
  {
    key: "pl_panel",
    name: "Operator panel",
    kind: "sub_assembly",
    location: "line1",
    parent: "rcf100",
    category: "controls",
    criticality: "medium",
  },
  {
    key: "pl_rotor",
    name: "Rotor index drive",
    kind: "sub_assembly",
    location: "line1",
    parent: "rcf100",
    category: "packaging",
    criticality: "high",
    manufacturer: "Allen-Bradley",
    model: "Servo drive and motor",
  },
  {
    key: "pl_rotor_gearbox",
    name: "Index gearbox",
    kind: "position",
    location: "line1",
    parent: "pl_rotor",
    category: "packaging",
    criticality: "high",
  },
  {
    key: "pl_rotor_home",
    name: "Rotor home sensor",
    kind: "position",
    location: "line1",
    parent: "pl_rotor",
    category: "controls",
    criticality: "medium",
  },
  {
    key: "pl_dispenser",
    name: "Cup dispenser",
    kind: "sub_assembly",
    location: "line1",
    parent: "rcf100",
    category: "packaging",
    criticality: "high",
  },
  {
    key: "pl_cups_lift",
    name: "Cups lift",
    kind: "position",
    location: "line1",
    parent: "pl_dispenser",
    category: "packaging",
    criticality: "medium",
  },
  {
    key: "pl_cup_ejector",
    name: "Cup ejector",
    kind: "position",
    location: "line1",
    parent: "pl_dispenser",
    category: "packaging",
    criticality: "medium",
  },
  {
    key: "pl_filling",
    name: "Filling station",
    kind: "sub_assembly",
    location: "line1",
    parent: "rcf100",
    category: "packaging",
    criticality: "high",
  },
  {
    key: "pl_filler_lift",
    name: "Filler lift",
    kind: "position",
    location: "line1",
    parent: "pl_filling",
    category: "packaging",
    criticality: "medium",
  },
  ...[1, 2, 3, 4].map(
    (n): DemoAsset => ({
      key: `pl_filler_${n}`,
      name: `Filler ${n}`,
      kind: "position",
      location: "line1",
      parent: "pl_filling",
      category: "packaging",
      criticality: "medium",
    }),
  ),
  {
    key: "pl_pump",
    name: "Dosing pump",
    kind: "position",
    location: "line1",
    parent: "pl_filling",
    category: "packaging",
    criticality: "high",
    manufacturer: "Netzsch",
    model: "NEMO NM021",
  },
  {
    key: "pl_level",
    name: "Product tank level control",
    kind: "position",
    location: "line1",
    parent: "pl_filling",
    category: "controls",
    criticality: "medium",
  },
  ...[1, 2].flatMap((n): DemoAsset[] => [
    {
      key: `pl_sealing_${n}`,
      name: `Sealing station ${n}`,
      kind: "sub_assembly",
      location: "line1",
      parent: "rcf100",
      category: "packaging",
      criticality: "high",
    },
    {
      key: `pl_sealer_${n}`,
      name: `Sealer ${n} head`,
      kind: "position",
      location: "line1",
      parent: `pl_sealing_${n}`,
      category: "packaging",
      criticality: "high",
    },
    {
      key: `pl_heater_${n}`,
      name: n === 1 ? "Heater 1 (zones 1–4)" : "Heater 2 (zones 5–8)",
      kind: "position",
      location: "line1",
      parent: `pl_sealing_${n}`,
      category: "controls",
      criticality: "high",
    },
  ]),
  {
    key: "pl_band",
    name: "Lidding film band and rewind",
    kind: "sub_assembly",
    location: "line1",
    parent: "rcf100",
    category: "packaging",
    criticality: "medium",
  },
  {
    key: "pl_exit",
    name: "Exit station",
    kind: "sub_assembly",
    location: "line1",
    parent: "rcf100",
    category: "packaging",
    criticality: "high",
  },
  {
    key: "pl_exit_lift",
    name: "Exit lift",
    kind: "position",
    location: "line1",
    parent: "pl_exit",
    category: "packaging",
    criticality: "medium",
  },
  {
    key: "pl_exit_conveyor",
    name: "Exit transporter",
    kind: "position",
    location: "line1",
    parent: "pl_exit",
    category: "conveying",
    criticality: "medium",
  },
  {
    key: "pl_washing",
    name: "Washing station",
    kind: "sub_assembly",
    location: "line1",
    parent: "rcf100",
    category: "packaging",
    criticality: "low",
  },
  {
    key: "pl_air",
    name: "Air supply and pressure switch",
    kind: "sub_assembly",
    location: "line1",
    parent: "rcf100",
    category: "utilities",
    criticality: "high",
  },
  {
    key: "pl_doors",
    name: "Door guards",
    kind: "sub_assembly",
    location: "line1",
    parent: "rcf100",
    category: "safety",
    criticality: "high",
  },
  {
    key: "pl_estop",
    name: "Emergency stop circuit",
    kind: "sub_assembly",
    location: "line1",
    parent: "rcf100",
    category: "safety",
    criticality: "high",
  },
];

/** A machine with its parts, written compactly: the parts inherit the machine's location. */
interface MachineSpec {
  key: string;
  name: string;
  location: string;
  category: DemoAssetCategory;
  criticality: DemoAsset["criticality"];
  manufacturer?: string;
  model?: string;
  serial?: string;
  parts?: ReadonlyArray<{
    key: string;
    name: string;
    category?: DemoAssetCategory;
    criticality?: DemoAsset["criticality"];
    manufacturer?: string;
    model?: string;
    positions?: ReadonlyArray<{ key: string; name: string; category?: DemoAssetCategory }>;
  }>;
}

function expand(spec: MachineSpec): DemoAsset[] {
  const out: DemoAsset[] = [
    {
      key: spec.key,
      name: spec.name,
      kind: "machine",
      location: spec.location,
      parent: null,
      category: spec.category,
      criticality: spec.criticality,
      ...(spec.manufacturer ? { manufacturer: spec.manufacturer } : {}),
      ...(spec.model ? { model: spec.model } : {}),
      ...(spec.serial ? { serial: spec.serial } : {}),
    },
  ];
  for (const part of spec.parts ?? []) {
    out.push({
      key: part.key,
      name: part.name,
      kind: "sub_assembly",
      location: spec.location,
      parent: spec.key,
      category: part.category ?? spec.category,
      criticality: part.criticality ?? spec.criticality,
      ...(part.manufacturer ? { manufacturer: part.manufacturer } : {}),
      ...(part.model ? { model: part.model } : {}),
    });
    for (const pos of part.positions ?? []) {
      out.push({
        key: pos.key,
        name: pos.name,
        kind: "position",
        location: spec.location,
        parent: part.key,
        category: pos.category ?? part.category ?? spec.category,
        criticality: "medium",
      });
    }
  }
  return out;
}

/** A conveyor with its drive motor and gearbox. */
function conveyor(key: string, name: string, location: string, serial: string): MachineSpec {
  return {
    key,
    name,
    location,
    category: "conveying",
    criticality: "medium",
    manufacturer: "Dorner",
    model: "3200 Series",
    serial,
    parts: [
      { key: `${key}_motor`, name: `${name} drive motor`, manufacturer: "SEW-Eurodrive" },
      { key: `${key}_belt`, name: `${name} belt` },
    ],
  };
}

const SYNTHETIC: readonly MachineSpec[] = [
  // Line 1 around the filler-sealer.
  conveyor("l1_infeed", "Line 1 cup magazine conveyor", "line1", "DC-31877"),
  conveyor("l1_outfeed", "Line 1 outfeed conveyor", "line1", "DC-31878"),
  {
    key: "l1_checkweigher",
    name: "Line 1 checkweigher",
    location: "line1",
    category: "packaging",
    criticality: "medium",
    manufacturer: "Mettler-Toledo",
    model: "C3570",
    serial: "MT-C3570-2291",
    parts: [{ key: "l1_checkweigher_reject", name: "Reject pusher", category: "packaging" }],
  },
  // Line 2: trays.
  {
    key: "l2_thermoformer",
    name: "Thermoformer TF-2",
    location: "line2",
    category: "packaging",
    criticality: "high",
    manufacturer: "Multivac",
    model: "R 245",
    serial: "MV-245-10412",
    parts: [
      { key: "l2_tf_heating", name: "Heating plate", category: "controls" },
      { key: "l2_tf_forming", name: "Forming station" },
      {
        key: "l2_tf_sealing",
        name: "Sealing station",
        positions: [
          { key: "l2_tf_sealing_die", name: "Sealing die" },
          { key: "l2_tf_sealing_vacuum", name: "Vacuum pump", category: "utilities" },
        ],
      },
      { key: "l2_tf_cutting", name: "Cross cutter" },
      { key: "l2_tf_chain", name: "Chain transport" },
      { key: "l2_tf_film", name: "Film unwind" },
    ],
  },
  {
    key: "l2_labeler",
    name: "Line 2 labeler",
    location: "line2",
    category: "packaging",
    criticality: "medium",
    manufacturer: "Herma",
    model: "500",
    serial: "HE-500-7781",
    parts: [{ key: "l2_labeler_applicator", name: "Label applicator" }],
  },
  {
    key: "l2_metal_detector",
    name: "Line 2 metal detector",
    location: "line2",
    category: "packaging",
    criticality: "high",
    manufacturer: "Loma",
    model: "IQ4",
    serial: "LM-IQ4-5520",
  },
  {
    key: "l2_case_packer",
    name: "Case packer CP-2",
    location: "line2",
    category: "packaging",
    criticality: "high",
    manufacturer: "Schneider Packaging",
    model: "Side load",
    serial: "SP-CP-0934",
    parts: [
      { key: "l2_cp_erector", name: "Case erector" },
      {
        key: "l2_cp_glue",
        name: "Hot melt glue unit",
        manufacturer: "Nordson",
        model: "ProBlue 7",
      },
      { key: "l2_cp_loader", name: "Product loader" },
    ],
  },
  conveyor("l2_conv_1", "Line 2 tray conveyor", "line2", "DC-31901"),
  conveyor("l2_conv_2", "Line 2 case conveyor", "line2", "DC-31902"),
  // Line 3: end of line.
  {
    key: "l3_case_sealer",
    name: "Case sealer",
    location: "line3",
    category: "packaging",
    criticality: "medium",
    manufacturer: "3M-Matic",
    model: "800a",
    serial: "3M-800A-1188",
  },
  {
    key: "l3_coder",
    name: "Case inkjet coder",
    location: "line3",
    category: "packaging",
    criticality: "medium",
    manufacturer: "Videojet",
    model: "2300",
    serial: "VJ-2300-4471",
  },
  {
    key: "l3_palletizer",
    name: "Robot palletizer",
    location: "line3",
    category: "handling",
    criticality: "high",
    manufacturer: "FANUC",
    model: "M-410iC/185",
    serial: "FA-M410-33019",
    parts: [
      { key: "l3_pal_robot", name: "Robot arm", category: "handling" },
      {
        key: "l3_pal_gripper",
        name: "Vacuum gripper",
        positions: [{ key: "l3_pal_gripper_pump", name: "Gripper vacuum generator" }],
      },
      { key: "l3_pal_turntable", name: "Pallet turntable" },
      { key: "l3_pal_fence", name: "Safety fence and light curtain", category: "safety" },
    ],
  },
  {
    key: "l3_wrapper",
    name: "Stretch wrapper",
    location: "line3",
    category: "handling",
    criticality: "medium",
    manufacturer: "Lantech",
    model: "Q-300",
    serial: "LT-Q300-6620",
    parts: [{ key: "l3_wrapper_carriage", name: "Film carriage" }],
  },
  conveyor("l3_conv_1", "Line 3 case accumulation conveyor", "line3", "DC-31950"),
  conveyor("l3_conv_2", "Line 3 pallet conveyor", "line3", "DC-31951"),
  // Utilities.
  ...[1, 2].map(
    (n): MachineSpec => ({
      key: `ut_compressor_${n}`,
      name: `Air compressor ${n}`,
      location: "compressor_room",
      category: "utilities",
      criticality: "high",
      manufacturer: "Atlas Copco",
      model: n === 1 ? "GA 30 VSD" : "GA 22",
      serial: n === 1 ? "AC-API-771203" : "AC-API-771845",
      parts: [
        { key: `ut_compressor_${n}_element`, name: `Compressor ${n} air end` },
        { key: `ut_compressor_${n}_motor`, name: `Compressor ${n} motor`, category: "controls" },
        { key: `ut_compressor_${n}_cooler`, name: `Compressor ${n} oil cooler` },
      ],
    }),
  ),
  {
    key: "ut_dryer",
    name: "Refrigerated air dryer",
    location: "compressor_room",
    category: "utilities",
    criticality: "medium",
    manufacturer: "Atlas Copco",
    model: "FD 70",
    serial: "AC-FD-44120",
  },
  {
    key: "ut_receiver",
    name: "Air receiver tank 1000 L",
    location: "compressor_room",
    category: "utilities",
    criticality: "medium",
  },
  {
    key: "ut_chiller",
    name: "Process water chiller",
    location: "utilities",
    category: "utilities",
    criticality: "high",
    manufacturer: "Carrier",
    model: "30RB",
    serial: "CR-30RB-90231",
    parts: [
      { key: "ut_chiller_compressor", name: "Chiller compressor" },
      { key: "ut_chiller_condenser", name: "Condenser coils" },
      { key: "ut_chiller_pump", name: "Chilled water pump" },
    ],
  },
  {
    key: "ut_boiler",
    name: "Steam boiler",
    location: "boiler_room",
    category: "utilities",
    criticality: "high",
    manufacturer: "Cleaver-Brooks",
    model: "CBEX 100",
    serial: "CB-100-5512",
    parts: [
      { key: "ut_boiler_burner", name: "Burner and flame safeguard", category: "safety" },
      { key: "ut_boiler_feed", name: "Feed water pump" },
      { key: "ut_boiler_softener", name: "Water softener" },
    ],
  },
  {
    key: "ut_cip",
    name: "CIP skid",
    location: "utilities",
    category: "utilities",
    criticality: "medium",
    manufacturer: "Alfa Laval",
    model: "CIP 200",
    serial: "AL-CIP-2044",
    parts: [
      { key: "ut_cip_pump", name: "CIP supply pump" },
      { key: "ut_cip_tanks", name: "Caustic and acid tanks" },
    ],
  },
  {
    key: "ut_switchboard",
    name: "Main switchboard MSB-1",
    location: "utilities",
    category: "controls",
    criticality: "high",
    manufacturer: "Eaton",
    model: "Pow-R-Line",
  },
  {
    key: "ut_transformer",
    name: "Transformer T1 480/208 V",
    location: "utilities",
    category: "controls",
    criticality: "high",
    manufacturer: "Square D",
  },
  {
    key: "ut_generator",
    name: "Emergency generator",
    location: "utilities",
    category: "facility",
    criticality: "high",
    manufacturer: "Cummins",
    model: "C150 D6",
    serial: "CU-C150-88103",
  },
  // Warehouse.
  ...[1, 2, 3, 4].map(
    (n): MachineSpec => ({
      key: `wh_forklift_${n}`,
      name: `Forklift ${n}`,
      location: "warehouse",
      category: "handling",
      criticality: "medium",
      manufacturer: n <= 2 ? "Toyota" : "Hyster",
      model: n <= 2 ? "8FBE20U" : "E50XN",
      serial: `FL-${2200 + n * 17}`,
      parts: [
        { key: `wh_forklift_${n}_mast`, name: `Forklift ${n} mast and chains` },
        {
          key: `wh_forklift_${n}_battery`,
          name: `Forklift ${n} traction battery`,
          category: "controls",
        },
      ],
    }),
  ),
  ...[1, 2].map(
    (n): MachineSpec => ({
      key: `wh_charger_${n}`,
      name: `Battery charger ${n}`,
      location: "warehouse",
      category: "controls",
      criticality: "low",
      manufacturer: "EnerSys",
      model: "Express",
    }),
  ),
  ...[1, 2, 3].map(
    (n): MachineSpec => ({
      key: `wh_dock_${n}`,
      name: `Dock leveler ${n}`,
      location: "docks",
      category: "handling",
      criticality: "medium",
      manufacturer: "Rite-Hite",
      model: "HL-7000",
      parts: [{ key: `wh_dock_${n}_hydraulics`, name: `Dock leveler ${n} hydraulic unit` }],
    }),
  ),
  ...[1, 2].map(
    (n): MachineSpec => ({
      key: `wh_door_${n}`,
      name: `Rapid roll door ${n}`,
      location: "docks",
      category: "facility",
      criticality: "low",
      manufacturer: "Rytec",
      model: "Spiral",
    }),
  ),
  // Workshop.
  {
    key: "ws_lathe",
    name: "Lathe",
    location: "workshop",
    category: "tools",
    criticality: "low",
    manufacturer: "Jet",
    model: "GH-1440W",
  },
  {
    key: "ws_drill",
    name: "Drill press",
    location: "workshop",
    category: "tools",
    criticality: "low",
    manufacturer: "Jet",
    model: "JDP-17",
  },
  {
    key: "ws_welder",
    name: "MIG welder",
    location: "workshop",
    category: "tools",
    criticality: "low",
    manufacturer: "Miller",
    model: "Millermatic 255",
  },
  {
    key: "ws_washer",
    name: "Parts washer",
    location: "workshop",
    category: "tools",
    criticality: "low",
  },
  // Building.
  ...[1, 2, 3].map(
    (n): MachineSpec => ({
      key: `rf_hvac_${n}`,
      name: `Rooftop HVAC unit ${n}`,
      location: "roof",
      category: "facility",
      criticality: n === 1 ? "medium" : "low",
      manufacturer: "Trane",
      model: "Voyager",
      parts: [{ key: `rf_hvac_${n}_filters`, name: `HVAC unit ${n} filters` }],
    }),
  ),
  {
    key: "fc_fire_pump",
    name: "Fire pump",
    location: "utilities",
    category: "safety",
    criticality: "high",
    manufacturer: "Aurora",
    model: "481",
  },
  {
    key: "ha_mcc",
    name: "Motor control center MCC-1",
    location: "hall_a",
    category: "controls",
    criticality: "high",
    manufacturer: "Allen-Bradley",
    model: "CENTERLINE 2100",
    parts: [1, 2, 3, 4, 5, 6].map((n) => ({
      key: `ha_mcc_bucket_${n}`,
      name: `MCC-1 bucket ${n}`,
    })),
  },
  {
    key: "ut_compressor_3",
    name: "Air compressor 3 (standby)",
    location: "compressor_room",
    category: "utilities",
    criticality: "medium",
    manufacturer: "Kaeser",
    model: "SK 15",
    serial: "KA-SK15-20877",
    parts: [
      { key: "ut_compressor_3_element", name: "Compressor 3 air end" },
      { key: "ut_compressor_3_motor", name: "Compressor 3 motor", category: "controls" },
      { key: "ut_compressor_3_cooler", name: "Compressor 3 cooler" },
    ],
  },
  ...[1, 2].map(
    (n): MachineSpec => ({
      key: `rf_exhaust_${n}`,
      name: `Hall A exhaust fan ${n}`,
      location: "roof",
      category: "facility",
      criticality: "low",
      manufacturer: "Greenheck",
    }),
  ),
  {
    key: "wh_scale",
    name: "Truck scale",
    location: "docks",
    category: "handling",
    criticality: "medium",
    manufacturer: "Fairbanks",
  },
  {
    key: "fc_eyewash",
    name: "Emergency eyewash stations",
    location: "hall_a",
    category: "safety",
    criticality: "medium",
  },
];

/** Every asset of the demo plant, parents before their children. */
export const DEMO_ASSETS: readonly DemoAsset[] = [...RCF100, ...SYNTHETIC.flatMap(expand)];

/**
 * A fault the history is drawn from: the request an operator types (English and Spanish), the
 * work order it becomes, what the technician found and did, and how long the machine stood.
 */
export interface DemoFault {
  asset: string;
  request_en: string;
  request_es: string;
  wo_title: string;
  category: DemoWoCategory;
  cause: string;
  action: string;
  /** Typical downtime in minutes; 0 = the machine kept running. */
  downtime_min: number;
  priority: "low" | "medium" | "high" | "critical";
}

export const DEMO_FAULTS: readonly DemoFault[] = [
  // RCF-100 — its typical faults.
  {
    asset: "pl_sealer_1",
    request_en: "Sealer 1 does not go down",
    request_es: "La selladora 1 no baja",
    wo_title: "Sealer 1 not reaching the down position",
    category: "pneumatic",
    cause: "Down-position sensor of sealer 1 had moved on its bracket",
    action: "Realigned and locked the sensor, ran 50 test cycles",
    downtime_min: 45,
    priority: "critical",
  },
  {
    asset: "pl_sealer_2",
    request_en: "Sealer 2 stays up, cups leave unsealed",
    request_es: "La selladora 2 se queda arriba, los vasos salen sin sellar",
    wo_title: "Sealer 2 stays up",
    category: "pneumatic",
    cause: "Coil of the sealer 2 valve burnt out",
    action: "Replaced the valve coil, checked the other valve coils",
    downtime_min: 70,
    priority: "critical",
  },
  {
    asset: "pl_heater_1",
    request_en: "Heater 1 low temperature alarm",
    request_es: "Alarma de temperatura baja en el calentador 1",
    wo_title: "Heater 1 below set point",
    category: "electrical",
    cause: "Heating cartridge of zone 3 open circuit",
    action: "Replaced the zone 3 cartridge, verified all four zones reach set point",
    downtime_min: 95,
    priority: "high",
  },
  {
    asset: "pl_heater_2",
    request_en: "Heater 2 too hot, lids burning",
    request_es: "El calentador 2 está muy caliente, se queman las tapas",
    wo_title: "Heater 2 over temperature",
    category: "electrical",
    cause: "Thermocouple of zone 6 loose in its well",
    action: "Reseated and tightened the thermocouple, checked the controller offsets",
    downtime_min: 40,
    priority: "high",
  },
  {
    asset: "pl_cups_lift",
    request_en: "Cups lift does not reach the top",
    request_es: "El elevador de vasos no llega arriba",
    wo_title: "Cups lift short of the top position",
    category: "pneumatic",
    cause: "Regulator on the lift valve set too low after cleaning",
    action: "Set the regulator back to 5.5 bar and locked it",
    downtime_min: 25,
    priority: "high",
  },
  {
    asset: "pl_filler_3",
    request_en: "Filler 3 does not come back up",
    request_es: "La llenadora 3 no vuelve a subir",
    wo_title: "Filler 3 slow to return",
    category: "pneumatic",
    cause: "Worn rod seal on the filler 3 cylinder",
    action: "Replaced the cylinder seal kit",
    downtime_min: 60,
    priority: "high",
  },
  {
    asset: "pl_dispenser",
    request_en: "Cups stuck in the dispenser",
    request_es: "Vasos atascados en el dispensador",
    wo_title: "Cups jamming in the dispenser",
    category: "mechanical",
    cause: "Deformed cup stack from a damaged carton",
    action: "Cleared the stack, adjusted the dispenser guides, told the warehouse about the carton",
    downtime_min: 20,
    priority: "high",
  },
  {
    asset: "pl_level",
    request_en: "Low product level alarm",
    request_es: "Alarma de nivel bajo de producto",
    wo_title: "Low product level in the filler tank",
    category: "mechanical",
    cause: "Supply valve from the kitchen left half closed",
    action: "Opened the valve; showed the operators where it is",
    downtime_min: 15,
    priority: "medium",
  },
  {
    asset: "pl_air",
    request_en: "Low air pressure alarm on line 1",
    request_es: "Alarma de presión de aire baja en la línea 1",
    wo_title: "Low air pressure on the filler-sealer",
    category: "pneumatic",
    cause: "Compressor 2 tripped on high temperature",
    action: "Reset the compressor, cleaned the cooler and the intake filter",
    downtime_min: 35,
    priority: "critical",
  },
  {
    asset: "pl_doors",
    request_en: "Door open alarm but the doors are closed",
    request_es: "Alarma de puerta abierta pero las puertas están cerradas",
    wo_title: "Door guard alarm with the doors closed",
    category: "safety",
    cause: "Actuator of the rear door switch bent",
    action: "Replaced the actuator and tested every door",
    downtime_min: 30,
    priority: "high",
  },
  {
    asset: "pl_rotor",
    request_en: "Rotor does not index",
    request_es: "El rotor no avanza",
    wo_title: "Rotor not indexing",
    category: "electrical",
    cause: "Servo drive faulted after a power dip",
    action: "Reset the drive, homed the rotor, checked the supply voltage log",
    downtime_min: 50,
    priority: "critical",
  },
  {
    asset: "pl_rotor_home",
    request_en: "Rotor homing takes too long",
    request_es: "El rotor tarda mucho en buscar el origen",
    wo_title: "Rotor homing timeout",
    category: "electrical",
    cause: "Home sensor covered with product residue",
    action: "Cleaned the sensor and added it to the weekly cleaning",
    downtime_min: 20,
    priority: "medium",
  },
  {
    asset: "pl_band",
    request_en: "Film rewind keeps running",
    request_es: "El rebobinado de la película no para",
    wo_title: "Band rewind does not stop",
    category: "electrical",
    cause: "Rewind stop sensor dirty",
    action: "Cleaned the sensor, adjusted its sensitivity",
    downtime_min: 15,
    priority: "medium",
  },
  {
    asset: "pl_exit_lift",
    request_en: "Exit lift stuck down",
    request_es: "El elevador de salida está trabado abajo",
    wo_title: "Exit lift stuck in the down position",
    category: "pneumatic",
    cause: "Flow control on the exit lift closed too far",
    action: "Opened the flow control two turns, set the speed",
    downtime_min: 25,
    priority: "high",
  },
  {
    asset: "pl_exit_conveyor",
    request_en: "Cups not detected at the exit",
    request_es: "No detecta los vasos en la salida",
    wo_title: "Cup exit sensor misses cups",
    category: "electrical",
    cause: "Exit sensor knocked out of line",
    action: "Realigned the sensor and fitted a guard",
    downtime_min: 10,
    priority: "medium",
  },
  {
    asset: "pl_cup_ejector",
    request_en: "Missing cups counted, machine stopped",
    request_es: "Cuenta vasos faltantes y se para la máquina",
    wo_title: "Cup missing counter stops the machine",
    category: "mechanical",
    cause: "Ejector finger worn, cups dropped sideways",
    action: "Replaced the ejector finger",
    downtime_min: 40,
    priority: "high",
  },
  // Synthetic machines.
  {
    asset: "ut_compressor_1",
    request_en: "Compressor 1 high temperature warning",
    request_es: "Advertencia de temperatura alta en el compresor 1",
    wo_title: "Compressor 1 running hot",
    category: "mechanical",
    cause: "Oil cooler fins clogged with dust",
    action: "Blew out the cooler, scheduled monthly cleaning",
    downtime_min: 0,
    priority: "medium",
  },
  {
    asset: "wh_forklift_2",
    request_en: "Forklift 2 leaking hydraulic oil",
    request_es: "El montacargas 2 pierde aceite hidráulico",
    wo_title: "Forklift 2 hydraulic leak",
    category: "mechanical",
    cause: "Tilt cylinder hose chafed",
    action: "Replaced the hose and cleaned the floor",
    downtime_min: 180,
    priority: "high",
  },
  {
    asset: "l2_conv_1_belt",
    request_en: "Tray conveyor belt running off",
    request_es: "La banda del transportador de bandejas se sale",
    wo_title: "Tray conveyor belt tracking",
    category: "mechanical",
    cause: "Tail pulley out of square",
    action: "Squared the pulley and re-tensioned the belt",
    downtime_min: 30,
    priority: "medium",
  },
  {
    asset: "l2_labeler_applicator",
    request_en: "Labels crooked on the trays",
    request_es: "Las etiquetas salen torcidas en las bandejas",
    wo_title: "Labeler misaligned labels",
    category: "mechanical",
    cause: "Peel plate loose",
    action: "Tightened and reset the peel plate",
    downtime_min: 15,
    priority: "low",
  },
  {
    asset: "l3_pal_gripper",
    request_en: "Palletizer drops cases",
    request_es: "El paletizador deja caer las cajas",
    wo_title: "Palletizer gripper losing vacuum",
    category: "pneumatic",
    cause: "Split suction cup on the gripper",
    action: "Replaced the suction cups",
    downtime_min: 55,
    priority: "high",
  },
  {
    asset: "ut_chiller",
    request_en: "Chiller alarm, water too warm",
    request_es: "Alarma del enfriador, el agua está caliente",
    wo_title: "Chiller low refrigerant",
    category: "mechanical",
    cause: "Leak at a flare fitting",
    action: "Contractor repaired the leak and recharged",
    downtime_min: 0,
    priority: "high",
  },
  {
    asset: "ut_boiler_burner",
    request_en: "Boiler flame failure",
    request_es: "Falla de llama en la caldera",
    wo_title: "Boiler flame failure lockout",
    category: "safety",
    cause: "Dirty flame scanner",
    action: "Cleaned the scanner and reset the safeguard",
    downtime_min: 45,
    priority: "critical",
  },
  {
    asset: "wh_dock_1",
    request_en: "Dock 1 leveler will not rise",
    request_es: "La rampa del muelle 1 no sube",
    wo_title: "Dock leveler 1 does not raise",
    category: "mechanical",
    cause: "Low hydraulic oil",
    action: "Topped up oil, found no leak, will watch",
    downtime_min: 0,
    priority: "medium",
  },
  {
    asset: "l2_tf_film",
    request_en: "Thermoformer film tearing",
    request_es: "Se rompe la película en la termoformadora",
    wo_title: "Film tearing at the unwind",
    category: "mechanical",
    cause: "Dancer brake too tight",
    action: "Adjusted the brake, changed the film roll",
    downtime_min: 35,
    priority: "high",
  },
  {
    asset: "l2_cp_glue",
    request_en: "Case packer glue not sticking",
    request_es: "El pegamento de la encajonadora no pega",
    wo_title: "Hot melt nozzle clogged",
    category: "cleaning",
    cause: "Charred glue in the nozzle",
    action: "Replaced the nozzle, cleaned the tank",
    downtime_min: 40,
    priority: "high",
  },
  {
    asset: "l2_metal_detector",
    request_en: "Metal detector rejecting good trays",
    request_es: "El detector de metales rechaza bandejas buenas",
    wo_title: "Metal detector false rejects",
    category: "electrical",
    cause: "Product effect after a recipe change",
    action: "Re-learned the product, verified with test pieces",
    downtime_min: 20,
    priority: "high",
  },
  {
    asset: "l1_checkweigher",
    request_en: "Checkweigher weights look wrong",
    request_es: "Los pesos de la balanza parecen incorrectos",
    wo_title: "Checkweigher calibration",
    category: "electrical",
    cause: "Out of calibration",
    action: "Calibrated with test weights",
    downtime_min: 15,
    priority: "medium",
  },
];

export interface DemoChecklistItem {
  label: string;
  kind: "pass_fail" | "text";
}

export interface DemoPm {
  key: string;
  asset: string;
  title: string;
  description: string;
  interval_count: number;
  interval_unit: "day" | "week" | "month" | "year";
  mode: "fixed" | "floating";
  lead_days: number;
  assignee: string;
  priority: "low" | "medium" | "high";
  /** The first due date (`start_at`), in days before the seeding day (the end of that day). */
  start_days_ago: number;
  checklist: readonly DemoChecklistItem[];
}

export const DEMO_PM: readonly DemoPm[] = [
  {
    key: "pm_rotor_lube",
    start_days_ago: 86,
    asset: "pl_rotor",
    title: "Lubricate the rotor bearings and the index gearbox",
    description: "Machine stopped and locked out. Use the food-grade grease from the blue cabinet.",
    interval_count: 1,
    interval_unit: "week",
    mode: "fixed",
    lead_days: 2,
    assignee: "tech_luis",
    priority: "medium",
    checklist: [
      { label: "Lockout applied", kind: "pass_fail" },
      { label: "Rotor bearings greased (2 shots each)", kind: "pass_fail" },
      { label: "Gearbox oil level in the sight glass", kind: "pass_fail" },
      { label: "No play at the index table", kind: "pass_fail" },
      { label: "Grease used and remarks", kind: "text" },
    ],
  },
  {
    key: "pm_heaters",
    start_days_ago: 80,
    asset: "rcf100",
    title: "Check the heaters and the sealing heads",
    description: "Compare every heater zone with the set point; inspect the sealing faces.",
    interval_count: 1,
    interval_unit: "month",
    mode: "floating",
    lead_days: 3,
    assignee: "tech_tom",
    priority: "high",
    checklist: [
      { label: "Heater 1 zones within 5 °C of the set point", kind: "pass_fail" },
      { label: "Heater 2 zones within 5 °C of the set point", kind: "pass_fail" },
      { label: "Sealing faces clean and flat", kind: "pass_fail" },
      { label: "Seal test: 10 cups peel test passed", kind: "pass_fail" },
      { label: "Temperatures read", kind: "text" },
    ],
  },
  {
    key: "pm_fillers",
    start_days_ago: 85,
    asset: "pl_filling",
    title: "Clean and inspect the fillers",
    description: "After the weekly wash: nozzles, seals and the filler lift.",
    interval_count: 1,
    interval_unit: "week",
    mode: "floating",
    lead_days: 1,
    assignee: "tech_luis",
    priority: "medium",
    checklist: [
      { label: "Nozzles 1–4 clean, no drips", kind: "pass_fail" },
      { label: "Filler lift moves freely", kind: "pass_fail" },
      { label: "Dosing pump seal dry", kind: "pass_fail" },
      { label: "Remarks", kind: "text" },
    ],
  },
  {
    key: "pm_safety",
    start_days_ago: 83,
    asset: "rcf100",
    title: "Test the emergency stops and the door guards",
    description: "Every e-stop button and every door switch must stop the machine.",
    interval_count: 1,
    interval_unit: "month",
    mode: "fixed",
    lead_days: 5,
    assignee: "tech_kim",
    priority: "high",
    checklist: [
      { label: "Every emergency stop stops the machine", kind: "pass_fail" },
      { label: "Every door switch stops the machine", kind: "pass_fail" },
      { label: "Reset works only with the doors closed", kind: "pass_fail" },
    ],
  },
  {
    key: "pm_compressor",
    start_days_ago: 94,
    asset: "ut_compressor_1",
    title: "Compressor service",
    description: "Service kit A. Record the running hours.",
    interval_count: 3,
    interval_unit: "month",
    mode: "fixed",
    lead_days: 7,
    assignee: "tech_tom",
    priority: "medium",
    checklist: [
      { label: "Air filter replaced", kind: "pass_fail" },
      { label: "Oil level correct", kind: "pass_fail" },
      { label: "Condensate drain tested", kind: "pass_fail" },
      { label: "Running hours", kind: "text" },
    ],
  },
  {
    key: "pm_forklifts",
    start_days_ago: 84,
    asset: "wh_forklift_1",
    title: "Forklift safety inspection",
    description: "Brakes, horn, lights, chains, forks, battery water.",
    interval_count: 1,
    interval_unit: "week",
    mode: "floating",
    lead_days: 1,
    assignee: "tech_kim",
    priority: "medium",
    checklist: [
      { label: "Brakes and parking brake", kind: "pass_fail" },
      { label: "Horn, lights and beacon", kind: "pass_fail" },
      { label: "Mast chains and forks", kind: "pass_fail" },
      { label: "Battery water level", kind: "pass_fail" },
    ],
  },
  {
    key: "pm_chiller",
    start_days_ago: 78,
    asset: "ut_chiller",
    title: "Clean the chiller condenser coils",
    description: "Low-pressure water from the inside out.",
    interval_count: 1,
    interval_unit: "month",
    mode: "fixed",
    lead_days: 5,
    assignee: "tech_tom",
    priority: "low",
    checklist: [
      { label: "Coils cleaned", kind: "pass_fail" },
      { label: "Fans turn freely", kind: "pass_fail" },
    ],
  },
  {
    key: "pm_fire_pump",
    start_days_ago: 87,
    asset: "fc_fire_pump",
    title: "Fire pump weekly run",
    description: "Run the pump for 10 minutes; record the pressures.",
    interval_count: 1,
    interval_unit: "week",
    mode: "fixed",
    lead_days: 1,
    assignee: "tech_kim",
    priority: "high",
    checklist: [
      { label: "Pump started automatically on pressure drop", kind: "pass_fail" },
      { label: "Suction and discharge pressures", kind: "text" },
    ],
  },
];

export type DemoHoldReason =
  | "waiting_parts"
  | "waiting_vendor"
  | "waiting_approval"
  | "waiting_access"
  | "other";

/**
 * Work that is not a breakdown — improvements, inspections, parts to order — written directly as
 * work orders. They fill the open end of the list: open, in progress, on hold, overdue.
 */
export interface DemoTask {
  key: string;
  asset: string;
  title: string;
  description: string;
  type: "corrective" | "inspection" | "other";
  category: DemoWoCategory;
  priority: "low" | "medium" | "high";
  assignee: string;
  /** Where the task stands on the seeding day. */
  state: "open" | "in_progress" | "on_hold" | "done";
  created_days_ago: number;
  /** Due at the end of the day this many days from the seeding day (negative: overdue). */
  due_in_days: number | null;
  hold?: { reason: DemoHoldReason; note: string };
  /** A finished task: what was found and done. */
  cause?: string;
  action?: string;
}

export const DEMO_TASKS: readonly DemoTask[] = [
  {
    key: "heater_spares",
    asset: "pl_heater_1",
    title: "Keep two spare heater cartridges for sealing station 1",
    description: "Zone 3 failed twice this quarter. Two cartridges on the shelf, labelled.",
    type: "other",
    category: "electrical",
    priority: "medium",
    assignee: "tech_tom",
    state: "on_hold",
    created_days_ago: 12,
    due_in_days: 5,
    hold: { reason: "waiting_parts", note: "Two cartridges ordered, delivery expected next week." },
  },
  {
    key: "tray_belt",
    asset: "l2_conv_1_belt",
    title: "Replace the tray conveyor belt",
    description: "The belt edge is frayed where it ran off. Replace before it tears.",
    type: "corrective",
    category: "mechanical",
    priority: "medium",
    assignee: "tech_kim",
    state: "on_hold",
    created_days_ago: 9,
    due_in_days: -2,
    hold: { reason: "waiting_parts", note: "Belt ordered from the conveyor supplier." },
  },
  {
    key: "exit_guard",
    asset: "pl_exit_conveyor",
    title: "Fit a guard over the cup exit sensor",
    description:
      "The sensor was knocked out of line again. A small bracket guard from the workshop.",
    type: "other",
    category: "mechanical",
    priority: "low",
    assignee: "tech_luis",
    state: "open",
    created_days_ago: 6,
    due_in_days: 10,
  },
  {
    key: "light_curtain",
    asset: "l3_pal_fence",
    title: "Check the light curtain muting after the palletizer program change",
    description: "Walk-through test of every muting sensor with the integrator.",
    type: "inspection",
    category: "safety",
    priority: "high",
    assignee: "tech_kim",
    state: "on_hold",
    created_days_ago: 5,
    due_in_days: 2,
    hold: { reason: "waiting_vendor", note: "The integrator visits on Thursday." },
  },
  {
    key: "forklift_seatbelt",
    asset: "wh_forklift_3",
    title: "Forklift 3 travels with the seat belt open",
    description: "The seat belt switch should stop travel. Forklift parked until fixed.",
    type: "corrective",
    category: "safety",
    priority: "high",
    assignee: "tech_kim",
    state: "in_progress",
    created_days_ago: 1,
    due_in_days: 0,
  },
  {
    key: "hvac_noise",
    asset: "rf_hvac_2",
    title: "HVAC unit 2 fan bearing noise",
    description: "Grinding noise from the supply fan, loudest at start-up.",
    type: "corrective",
    category: "mechanical",
    priority: "medium",
    assignee: "tech_tom",
    state: "open",
    created_days_ago: 14,
    due_in_days: -4,
  },
  {
    key: "panel_screen",
    asset: "pl_panel",
    title: "Operator panel screen hard to read",
    description: "The touch screen is scratched and dim; replace the panel or its screen.",
    type: "other",
    category: "electrical",
    priority: "low",
    assignee: "tech_tom",
    state: "on_hold",
    created_days_ago: 20,
    due_in_days: null,
    hold: { reason: "waiting_approval", note: "Quote for a new panel sent for approval." },
  },
  {
    key: "welder_feed",
    asset: "ws_welder",
    title: "Repair the MIG welder wire feed",
    description: "Wire feed slips; check the drive rolls and the liner.",
    type: "corrective",
    category: "mechanical",
    priority: "low",
    assignee: "tech_luis",
    state: "open",
    created_days_ago: 3,
    due_in_days: null,
  },
  {
    key: "mcc_thermal",
    asset: "ha_mcc",
    title: "Thermal imaging of MCC-1",
    description: "Yearly thermal scan of every bucket under load.",
    type: "inspection",
    category: "electrical",
    priority: "medium",
    assignee: "tech_tom",
    state: "done",
    created_days_ago: 30,
    due_in_days: -25,
    cause: "Bucket 4 terminals 8 °C warmer than the others",
    action: "Retightened the bucket 4 terminals; the second scan was normal",
  },
  {
    key: "chain_check",
    asset: "l2_tf_chain",
    title: "Measure the thermoformer chain elongation",
    description: "Measure over 20 links on both sides and compare with the limit.",
    type: "inspection",
    category: "mechanical",
    priority: "medium",
    assignee: "tech_kim",
    state: "in_progress",
    created_days_ago: 2,
    due_in_days: 3,
  },
  {
    key: "air_leaks",
    asset: "pl_air",
    title: "Air leak survey on line 1",
    description: "Ultrasonic leak survey of the filler-sealer and its supply.",
    type: "inspection",
    category: "pneumatic",
    priority: "medium",
    assignee: "tech_luis",
    state: "done",
    created_days_ago: 40,
    due_in_days: -35,
    cause: "Three leaking fittings at the filling station",
    action: "Replaced the three fittings; about 4 cfm less air used",
  },
  {
    key: "eyewash_signs",
    asset: "fc_eyewash",
    title: "Replace the faded eyewash signs",
    description: "Both signs in Hall A are faded; new ones are in the safety cabinet.",
    type: "other",
    category: "safety",
    priority: "low",
    assignee: "tech_kim",
    state: "open",
    created_days_ago: 8,
    due_in_days: -1,
  },
  {
    key: "dock_lip",
    asset: "wh_dock_2",
    title: "Dock leveler 2 lip does not extend fully",
    description: "The lip stops halfway; trucks with a high bed cannot be loaded at dock 2.",
    type: "corrective",
    category: "mechanical",
    priority: "medium",
    assignee: "tech_kim",
    state: "open",
    created_days_ago: 4,
    due_in_days: 6,
  },
];

/** Short notes people leave on work orders and requests, in the writer's language. */
export const DEMO_PHRASES = {
  /** A technician starting on a breakdown. */
  start: {
    en: ["On my way.", "Looking at it now.", "At the machine, checking."],
    es: ["Voy para allá.", "Lo estoy revisando.", "Ya estoy en la máquina."],
  },
  /** A technician after the repair. */
  done: {
    en: [
      "Tested for 20 cycles, running normally.",
      "Checked the other stations too, all fine.",
      "Used a spare from the workshop stock; we need to order another.",
      "Showed the operators what to watch for.",
    ],
    es: [
      "Probado 20 ciclos, funciona normal.",
      "Revisé las otras estaciones, todo bien.",
      "Usé un repuesto del taller; hay que pedir otro.",
      "Les mostré a los operadores qué revisar.",
    ],
  },
  /** A checklist item that failed during a PM. */
  pmFail: {
    en: "Not OK: {item}. Adjusted on the spot.",
    es: "No OK: {item}. Ajustado en el momento.",
  },
  /** The manager, reading the history. */
  manager: [
    "Second time this month. Let's look for the root cause.",
    "Please add the part to the spares list.",
    "Thanks, good work.",
    "Check the other station too while you are there.",
  ],
  /** Details an operator adds to a request. */
  detail: {
    en: [
      "It started after the shift change.",
      "Happened three times this morning.",
      "The alarm comes back after a reset.",
      "We restarted it once, same problem.",
    ],
    es: [
      "Empezó después del cambio de turno.",
      "Pasó tres veces esta mañana.",
      "La alarma vuelve después del reset.",
      "Reiniciamos una vez y sigue igual.",
    ],
  },
  /** An operator whose rejected request came back. */
  again: {
    en: "It happened again on the late shift.",
    es: "Pasó otra vez en el turno de la tarde.",
  },
  /** A technician putting a breakdown on hold. */
  hold: {
    waiting_parts: {
      en: "Waiting for the part; the machine runs meanwhile.",
      es: "Esperando el repuesto; la máquina sigue trabajando.",
    },
    waiting_vendor: {
      en: "The contractor is booked for the next visit.",
      es: "El contratista viene en la próxima visita.",
    },
  },
  /** Text answers of PM checklists; `{g}` is grams of grease. */
  checklist: {
    grease: { en: "{g} g of grease, no remarks", es: "{g} g de grasa, sin novedad" },
    remarks: {
      en: ["No remarks", "Nozzle 2 was dripping, tightened"],
      es: ["Sin novedad", "La boquilla 2 goteaba, apretada"],
    },
  },
} as const;

/** Why a manager rejected a request. */
export const DEMO_REJECT_REASONS: readonly string[] = [
  "Could not reproduce: the machine ran normally when checked.",
  "Normal behaviour after the recipe change; the settings were explained to the shift.",
  "Already fixed by the night shift.",
  "Operators clear this during the daily cleaning (see the checklist).",
];

/** Reports sent through `/report` without signing in (contracts §22). */
export const DEMO_ANONYMOUS: readonly { name: string; contact: string }[] = [
  { name: "Quality inspector", contact: "ext. 230" },
  { name: "Night shift lead", contact: "ext. 214" },
];

/** Stops that are not breakdowns (contracts §29): sanitation, a changeover, no material. */
export const DEMO_STOPS: readonly {
  asset: string;
  reason: "planned" | "changeover" | "no_material";
  days_ago: number;
  hour: number;
  minutes: number;
  reporter: string;
  note: string;
}[] = [
  {
    asset: "rcf100",
    reason: "no_material",
    days_ago: 33,
    hour: 8,
    minutes: 35,
    reporter: "op_ana",
    note: "Waited for lidding film from the warehouse",
  },
  {
    asset: "rcf100",
    reason: "planned",
    days_ago: 13,
    hour: 14,
    minutes: 240,
    reporter: "op_jose",
    note: "Weekly sanitation",
  },
  {
    asset: "rcf100",
    reason: "changeover",
    days_ago: 6,
    hour: 10,
    minutes: 50,
    reporter: "op_ana",
    note: "Changeover to 150 g cups",
  },
];

/**
 * The generated PDF manual pinned to the machine (contracts §27, 4.3 item 3): a few pages of plain
 * text the seeder lays out itself.
 */
export const DEMO_MANUAL = {
  title: "RCF-100 operating manual (demo)",
  file_name: "RCF-100-operating-manual-demo.pdf",
  asset: "rcf100",
  pages: [
    [
      "RCF-100 rotary cup filler-sealer",
      "Operating manual (demo copy for LineKeeper Up)",
      "",
      "1. Safety",
      "- Lock out the main switch and the air supply before any work inside the guards.",
      "- The heater zones stay hot for 30 minutes after switching off.",
      "- Never bridge a door switch. Every door guard must stop the machine.",
      "",
      "2. Machine overview",
      "Cups are taken from the dispenser by the cups lift and placed on the rotor.",
      "The servo-indexed rotor carries them past the filling station (four fillers",
      "and a dosing pump), two sealing stations with their heater zones, and the",
      "exit station, where the exit lift hands them to the exit transporter.",
    ],
    [
      "3. Start-up",
      "1. Air pressure at least 5.5 bar, product tank above the low level.",
      "2. Heaters on; wait until every zone reaches its set point.",
      "3. Home the rotor from the operator panel.",
      "4. Choose the recipe, load it, start the machine.",
      "",
      "4. Alarms and what to check first",
      "- Lift or sealer did not reach its position: air pressure, the position sensor,",
      "  the valve and its flow control.",
      "- Heater temperature low or high: the zone cartridge, the thermocouple.",
      "- Low air pressure: the compressors and the main regulator.",
      "- Door open: the door switch actuators.",
      "- Cups stuck or missing: the cup stack, the dispenser guides, the ejector.",
      "- Rotor does not index or home: the servo drive, the home sensor.",
    ],
    [
      "5. Daily cleaning",
      "- Wipe the fillers and the sealing faces with the approved cleaner.",
      "- Clean the position sensors and the rotor home sensor.",
      "",
      "6. Lubrication",
      "- Rotor bearings: 2 shots of food-grade grease every week.",
      "- Index gearbox: check the oil level every week, change every year.",
      "",
      "7. Service",
      "Record every repair as a work order in LineKeeper Up, with the cause and",
      "the action, so the next person finds it in the machine's history.",
    ],
  ],
} as const;

/** A procedure pinned to the rotor drive (contracts §27). */
export const DEMO_PROCEDURE = {
  title: "Rotor lubrication procedure",
  file_name: "rotor-lubrication-procedure.pdf",
  asset: "pl_rotor",
  pages: [
    [
      "Rotor lubrication procedure",
      "",
      "1. Stop the machine and lock out the main switch and the air.",
      "2. Open the rear guard.",
      "3. Grease each rotor bearing: 2 shots of food-grade grease.",
      "4. Check the index gearbox oil in the sight glass; top up if low.",
      "5. Turn the rotor by hand one full turn; it must move freely.",
      "6. Close the guard, remove the lockout, home the rotor.",
      "7. Record the grease used in the work order checklist.",
    ],
  ],
} as const;
