// The demo plant's spare parts (contracts §35, §33): about seventy parts for the storeroom of
// Riverside plant — bearings, seals, belts, heaters and thermocouples, sensors, electrical,
// pneumatics, filters, lubricants, consumables — with real-looking manufacturer part numbers,
// costs, minimums and bins `A-01…C-12`; what fits which machine (RCF-100's sub-assemblies and
// the synthetic lines); the opening count the manager receives at set-up; and what the finished
// work of the last 90 days took from the shelf. Two parts end below their minimum and one goes
// negative, so §36's alerts and the "Below minimum" list have something to show. Only generic
// storeroom terms enter the repository, as for the assets.

import { crossingsOf, formatStock, type StockAlertKind } from "../sync/stock-alerts.ts";
import { DEMO_ASSETS } from "./content.ts";
import {
  append,
  create,
  DEMO_SETUP_DAYS,
  type FinishedWork,
  type Planner,
  partToken,
  woToken,
} from "./plan.ts";

const MIN = 60_000;

export const DEMO_PART_CATEGORIES = [
  { key: "bearings", name: "Bearings" },
  { key: "seals", name: "Seals and gaskets" },
  { key: "belts", name: "Belts and chains" },
  { key: "heaters", name: "Heaters and thermocouples" },
  { key: "sensors", name: "Sensors" },
  { key: "electrical", name: "Electrical" },
  { key: "pneumatics", name: "Pneumatics" },
  { key: "filters", name: "Filters" },
  { key: "lubricants", name: "Lubricants" },
  { key: "consumables", name: "Consumables" },
] as const;

export type DemoPartCategory = (typeof DEMO_PART_CATEGORIES)[number]["key"];

export interface DemoPart {
  key: string;
  name: string;
  manufacturer: string;
  part_no: string;
  unit: string;
  unit_cost: number;
  /** Null = no minimum. */
  min_qty: number | null;
  bin: string;
  category: DemoPartCategory;
  /** Asset keys the part fits; empty = a plant-wide consumable. */
  fits: readonly string[];
  /** The count the manager receives at set-up (before what the history takes). */
  opening: number;
  /** How likely a finished work order on a fitting machine takes it (0–1). */
  use: number;
  /** Quantity taken at a time; default 1. */
  each?: number;
}

const P = (
  key: string,
  name: string,
  manufacturer: string,
  part_no: string,
  category: DemoPartCategory,
  bin: string,
  unit_cost: number,
  min_qty: number | null,
  opening: number,
  use: number,
  fits: readonly string[],
  extra: { unit?: string; each?: number } = {},
): DemoPart => ({
  key,
  name,
  manufacturer,
  part_no,
  unit: extra.unit ?? "pc",
  unit_cost,
  min_qty,
  bin,
  category,
  fits,
  opening,
  use,
  ...(extra.each ? { each: extra.each } : {}),
});

const LIFTS = ["pl_cups_lift", "pl_filler_lift", "pl_exit_lift"];
const COMPRESSORS = ["ut_compressor_1", "ut_compressor_2", "ut_compressor_3"];
const DOCKS = ["wh_dock_1_hydraulics", "wh_dock_2_hydraulics", "wh_dock_3_hydraulics"];

export const DEMO_PARTS: readonly DemoPart[] = [
  // Bearings (A-01 … A-04)
  P(
    "brg_6205",
    "Deep groove ball bearing 6205-2RS",
    "SKF",
    "6205-2RS1",
    "bearings",
    "A-01",
    12.5,
    4,
    8,
    0.5,
    ["pl_rotor_gearbox", "l1_infeed_motor", "l1_outfeed_motor", "pl_exit_conveyor"],
  ),
  P("brg_6305", "Ball bearing 6305-2Z", "SKF", "6305-2Z", "bearings", "A-01", 18.4, 2, 4, 0.3, [
    "pl_rotor_gearbox",
    "l2_tf_chain",
  ]),
  P(
    "brg_ucp205",
    "Pillow block bearing UCP205",
    "NTN",
    "UCP205D1",
    "bearings",
    "A-02",
    34,
    2,
    4,
    0.3,
    ["l1_infeed", "l1_outfeed", "pl_exit_conveyor", "l3_wrapper_carriage"],
  ),
  P(
    "brg_32008",
    "Taper roller bearing 32008",
    "Timken",
    "32008X",
    "bearings",
    "A-02",
    41,
    1,
    2,
    0.15,
    ["pl_rotor_gearbox"],
  ),
  P(
    "brg_needle",
    "Needle roller bearing HK1612",
    "INA",
    "HK1612",
    "bearings",
    "A-03",
    9.2,
    4,
    6,
    0.3,
    LIFTS,
  ),
  P("brg_linear", "Linear bearing LM16UU", "THK", "LM16UU", "bearings", "A-03", 15.8, 2, 4, 0.3, [
    ...LIFTS,
    "l2_tf_forming",
  ]),
  P("brg_thrust", "Thrust ball bearing 51105", "SKF", "51105", "bearings", "A-04", 22, 1, 2, 0.1, [
    "pl_rotor",
    "l3_pal_turntable",
  ]),
  P("brg_cam", "Cam follower CF10", "IKO", "CF10-1UUR", "bearings", "A-04", 27.5, 2, 3, 0.25, [
    "pl_rotor_gearbox",
    "pl_cup_ejector",
    "pl_dispenser",
  ]),
  // Seals and gaskets (A-05 … A-08)
  P(
    "seal_40x62",
    "Shaft seal 40×62×7 NBR",
    "Freudenberg",
    "BAUM 40-62-7",
    "seals",
    "A-05",
    6.4,
    4,
    8,
    0.4,
    ["pl_rotor_gearbox", "l1_infeed_motor", "l1_outfeed_motor"],
  ),
  P(
    "seal_oring_kit",
    "O-ring kit NBR 70, metric",
    "Trelleborg",
    "ORK-M-382",
    "seals",
    "A-05",
    48,
    1,
    2,
    0.15,
    ["pl_pump", "pl_filling", "ut_cip_pump"],
    { unit: "kit" },
  ),
  P(
    "seal_filler_piston",
    "Filler piston seal PTFE Ø40",
    "Custom build",
    "FS-40-PTFE",
    "seals",
    "A-06",
    38,
    8,
    16,
    0.6,
    ["pl_filler_1", "pl_filler_2", "pl_filler_3", "pl_filler_4", "pl_filling"],
    { each: 2 },
  ),
  P(
    "seal_pump_mech",
    "Mechanical seal 25 mm, EPDM/SiC",
    "EagleBurgmann",
    "MG1-25",
    "seals",
    "A-06",
    96,
    1,
    2,
    0.2,
    ["pl_pump", "ut_cip_pump", "ut_chiller_pump", "ut_boiler_feed"],
  ),
  P(
    "seal_sealer_gasket",
    "Sealing head gasket, silicone 280×12",
    "Custom build",
    "SG-280",
    "seals",
    "A-07",
    21,
    4,
    8,
    0.5,
    ["pl_sealer_1", "pl_sealer_2"],
  ),
  P(
    "seal_dosing_diaphragm",
    "Dosing pump diaphragm PTFE",
    "ProMinent",
    "1000246",
    "seals",
    "A-07",
    54,
    1,
    2,
    0.2,
    ["pl_pump"],
  ),
  P(
    "seal_vac_gasket",
    "Vacuum pump lid gasket",
    "Busch",
    "0486000015",
    "seals",
    "A-08",
    27,
    1,
    2,
    0.15,
    ["l2_tf_sealing_vacuum", "l3_pal_gripper_pump"],
  ),
  P(
    "seal_pneu_kit",
    "Cylinder seal kit Ø32",
    "Festo",
    "369196",
    "seals",
    "A-08",
    19,
    2,
    4,
    0.35,
    [...LIFTS, "pl_cup_ejector", "pl_doors", "l2_cp_erector"],
    { unit: "kit" },
  ),
  // Belts and chains (A-09 … A-12)
  P(
    "belt_pu_flat",
    "Flat belt PU 50 mm, endless 2 400 mm",
    "Habasit",
    "F-2",
    "belts",
    "A-09",
    84,
    1,
    2,
    0.2,
    ["l1_infeed_belt", "l1_outfeed_belt"],
  ),
  P(
    "belt_exit",
    "Exit transporter belt, modular 300 mm",
    "Intralox",
    "S900 Flush Grid",
    "belts",
    "A-09",
    62,
    2,
    3,
    0.3,
    ["pl_exit_conveyor", "pl_exit"],
    { unit: "m" },
  ),
  P(
    "belt_timing",
    "Timing belt HTD 8M-1200-30",
    "Gates",
    "8M-1200-30",
    "belts",
    "A-10",
    46,
    1,
    2,
    0.2,
    ["pl_rotor", "l2_tf_chain", "l3_wrapper_carriage"],
  ),
  P(
    "chain_10b",
    "Roller chain 10B-1, 5 m box",
    "Renold",
    "10B-1",
    "belts",
    "A-10",
    58,
    1,
    2,
    0.15,
    ["l2_tf_chain", "wh_forklift_1_mast", "wh_forklift_2_mast", "pl_exit_conveyor"],
    { unit: "box" },
  ),
  P("belt_v", "V-belt SPA 1250", "Optibelt", "SPA 1250", "belts", "A-11", 11, 2, 6, 0.35, [
    ...COMPRESSORS,
    "ut_chiller_compressor",
    "ut_dryer",
  ]),
  P("chain_link", "Connecting link 10B-1", "Renold", "10B-1 CL", "belts", "A-11", 4.8, 4, 10, 0.3, [
    "l2_tf_chain",
    "pl_exit_conveyor",
  ]),
  P(
    "belt_wrapper",
    "Wrapper carriage drive belt",
    "Robopac",
    "3120-0430",
    "belts",
    "A-12",
    39,
    1,
    2,
    0.2,
    ["l3_wrapper_carriage"],
  ),
  // Heaters and thermocouples (B-01 … B-04)
  P(
    "heater_cartridge",
    "Heater cartridge 12.5×80 mm, 400 W",
    "Watlow",
    "FIREROD J8A-15A",
    "heaters",
    "B-01",
    66,
    null,
    2,
    0.5,
    ["pl_heater_1", "pl_heater_2", "pl_sealer_1", "pl_sealer_2"],
  ),
  P(
    "heater_band",
    "Band heater 90 mm, 600 W",
    "Tempco",
    "MPP-00901",
    "heaters",
    "B-01",
    118,
    1,
    2,
    0.2,
    ["l2_tf_heating"],
  ),
  P(
    "tc_j",
    "Thermocouple type J, 3 × 150 mm, M8",
    "Omega",
    "JMQSS-M3E150",
    "heaters",
    "B-02",
    24,
    4,
    6,
    0.5,
    ["pl_heater_1", "pl_heater_2", "l2_tf_heating"],
  ),
  P(
    "tc_k",
    "Thermocouple type K, bayonet",
    "Omega",
    "KMTXL-062U",
    "heaters",
    "B-02",
    31,
    2,
    4,
    0.2,
    ["l2_cp_glue", "ut_boiler_burner"],
  ),
  P("ssr_25", "Solid-state relay 25 A", "Crydom", "D2425", "heaters", "B-03", 42, 2, 4, 0.3, [
    "pl_heater_1",
    "pl_heater_2",
    "pl_cabinet",
    "l2_tf_heating",
  ]),
  P(
    "heater_plate",
    "Sealing head heater plate 280×120",
    "Custom build",
    "HP-280",
    "heaters",
    "B-03",
    410,
    1,
    1,
    0.05,
    ["pl_sealer_1", "pl_sealer_2"],
  ),
  P(
    "glue_nozzle",
    "Hot-melt nozzle 0.018 in",
    "Nordson",
    "7156024",
    "heaters",
    "B-04",
    36,
    2,
    4,
    0.35,
    ["l2_cp_glue"],
  ),
  // Sensors (B-05 … B-08)
  P(
    "sens_prox_m12",
    "Inductive sensor M12, PNP, 4 mm",
    "ifm",
    "IFS204",
    "sensors",
    "B-05",
    38,
    4,
    8,
    0.5,
    ["pl_rotor_home", ...LIFTS, "pl_cup_ejector", "l2_tf_forming"],
  ),
  P(
    "sens_prox_m18",
    "Inductive sensor M18, PNP, 8 mm",
    "ifm",
    "IGS232",
    "sensors",
    "B-05",
    44,
    2,
    4,
    0.3,
    ["pl_sealer_1", "pl_sealer_2", "l3_pal_turntable"],
  ),
  P(
    "sens_photo",
    "Photoelectric sensor, retro-reflective",
    "Banner",
    "QS18VP6LV",
    "sensors",
    "B-06",
    61,
    2,
    4,
    0.4,
    [
      "pl_dispenser",
      "pl_exit_conveyor",
      "l1_infeed",
      "l1_outfeed",
      "l2_labeler_applicator",
      "l3_case_sealer",
    ],
  ),
  P("sens_level", "Capacitive level sensor", "ifm", "KI5085", "sensors", "B-06", 96, 1, 2, 0.15, [
    "pl_level",
    "pl_filling",
  ]),
  P(
    "sens_pressure",
    "Pressure switch 0–10 bar",
    "Festo",
    "SDE5-D10",
    "sensors",
    "B-07",
    78,
    1,
    2,
    0.2,
    ["pl_air", "ut_receiver", "ut_compressor_1", "ut_compressor_2"],
  ),
  P(
    "sens_safety_switch",
    "Safety door switch, tongue",
    "Euchner",
    "NZ1VZ-528E",
    "sensors",
    "B-07",
    112,
    1,
    2,
    0.2,
    ["pl_doors", "l3_pal_fence", "l2_tf_forming"],
  ),
  P(
    "sens_light_curtain",
    "Light curtain receiver, type 4, 900 mm",
    "SICK",
    "C4000 Standard",
    "sensors",
    "B-08",
    640,
    null,
    1,
    0.05,
    ["l3_pal_fence"],
  ),
  P(
    "sens_encoder",
    "Rotary encoder 1024 ppr",
    "Kübler",
    "8.5020.D512.1024",
    "sensors",
    "B-08",
    210,
    1,
    1,
    0.1,
    ["pl_rotor"],
  ),
  // Electrical (B-09 … B-12)
  P(
    "fuse_10a",
    "Fuse 10 A gG, 10×38",
    "Mersen",
    "10x38 gG 10A",
    "electrical",
    "B-09",
    1.9,
    20,
    50,
    0.5,
    ["pl_cabinet", "ha_mcc", "ut_switchboard"],
    { each: 3 },
  ),
  P(
    "fuse_2a",
    "Fuse 2 A gG, 10×38",
    "Mersen",
    "10x38 gG 2A",
    "electrical",
    "B-09",
    1.6,
    20,
    40,
    0.3,
    ["pl_cabinet", "ha_mcc"],
    { each: 2 },
  ),
  P(
    "contactor_9a",
    "Contactor 9 A, 24 V DC coil",
    "Allen-Bradley",
    "100-C09EJ10",
    "electrical",
    "B-10",
    58,
    2,
    4,
    0.3,
    ["pl_cabinet", "ha_mcc", "ut_compressor_1", "ut_compressor_2"],
  ),
  P(
    "relay_24v",
    "Interface relay 24 V DC",
    "Phoenix Contact",
    "2903370",
    "electrical",
    "B-10",
    14,
    4,
    8,
    0.4,
    ["pl_cabinet", "l2_thermoformer", "l3_palletizer"],
  ),
  P(
    "psu_24v",
    "Power supply 24 V DC, 10 A",
    "Allen-Bradley",
    "1606-XLE240E",
    "electrical",
    "B-11",
    230,
    1,
    1,
    0.05,
    ["pl_cabinet", "l3_palletizer"],
  ),
  P(
    "estop_button",
    "Emergency stop pushbutton, 40 mm",
    "Schneider Electric",
    "XB5AS8445",
    "electrical",
    "B-11",
    27,
    2,
    3,
    0.2,
    ["pl_estop", "pl_panel", "l3_palletizer"],
  ),
  P(
    "servo_cable",
    "Servo motor power cable 5 m",
    "Allen-Bradley",
    "2090-CPBM7DF-16AA05",
    "electrical",
    "B-12",
    168,
    null,
    1,
    0.05,
    ["pl_rotor"],
  ),
  P(
    "pilot_lamp",
    "Pilot light LED 24 V, green",
    "Schneider Electric",
    "XB5AVB3",
    "electrical",
    "B-12",
    12,
    4,
    6,
    0.3,
    ["pl_panel", "ha_mcc"],
  ),
  // Pneumatics (C-01 … C-03)
  P(
    "pneu_valve",
    "Solenoid valve 5/2, 24 V DC",
    "Festo",
    "VUVG-L10-M52-MT-M5-1P3",
    "pneumatics",
    "C-01",
    72,
    2,
    4,
    0.4,
    [...LIFTS, "pl_cup_ejector", "pl_air", "l2_cp_erector"],
  ),
  P(
    "pneu_cyl_32",
    "Cylinder ISO Ø32 × 100",
    "Festo",
    "DSBC-32-100-PPVA-N3",
    "pneumatics",
    "C-01",
    96,
    1,
    2,
    0.2,
    ["pl_cup_ejector", "pl_cups_lift", "l2_cp_erector", "l2_cp_loader"],
  ),
  P(
    "pneu_fitting",
    "Push-in fitting 8 mm, G1/4",
    "Festo",
    "QS-G1/4-8",
    "pneumatics",
    "C-02",
    3.1,
    20,
    40,
    0.5,
    ["pl_air", ...LIFTS, "l2_case_packer"],
    { each: 4 },
  ),
  P(
    "pneu_tube",
    "Polyurethane tube 8 mm, blue, 25 m",
    "Festo",
    "PUN-H-8X1,25-BL",
    "pneumatics",
    "C-02",
    41,
    1,
    2,
    0.2,
    ["pl_air", "l2_case_packer", "l3_palletizer"],
    { unit: "roll" },
  ),
  P(
    "pneu_silencer",
    "Silencer G1/8",
    "Festo",
    "U-1/8",
    "pneumatics",
    "C-03",
    2.4,
    10,
    20,
    0.3,
    ["pl_air", "pl_cups_lift", "l2_cp_erector"],
    { each: 2 },
  ),
  P(
    "pneu_regulator",
    "Filter regulator 1/4 in",
    "SMC",
    "AW20-F02",
    "pneumatics",
    "C-03",
    54,
    1,
    2,
    0.15,
    ["pl_air", "l2_case_packer", "l3_palletizer"],
  ),
  // Filters (C-04 … C-07)
  P(
    "filt_air_comp",
    "Compressor air filter element",
    "Atlas Copco",
    "1613 8721 00",
    "filters",
    "C-04",
    38,
    2,
    4,
    0.6,
    COMPRESSORS,
  ),
  P(
    "filt_oil_comp",
    "Compressor oil filter",
    "Atlas Copco",
    "1613 6105 90",
    "filters",
    "C-04",
    44,
    2,
    3,
    0.5,
    COMPRESSORS,
  ),
  P(
    "filt_separator",
    "Oil separator element",
    "Atlas Copco",
    "1613 7300 00",
    "filters",
    "C-05",
    210,
    1,
    1,
    0.1,
    COMPRESSORS,
  ),
  P(
    "filt_line",
    "Compressed-air line filter 5 µm",
    "Festo",
    "MS4-LFM-1/4-ARM",
    "filters",
    "C-05",
    29,
    2,
    4,
    0.3,
    ["pl_air", "ut_dryer"],
  ),
  P(
    "filt_hvac",
    "HVAC panel filter 595×595×48, MERV 8",
    "Camfil",
    "30/30",
    "filters",
    "C-06",
    17,
    6,
    12,
    0.5,
    ["rf_hvac_1_filters", "rf_hvac_2_filters"],
    { each: 2 },
  ),
  P(
    "filt_hyd",
    "Hydraulic return filter element",
    "Hydac",
    "0160 R 010 BN4HC",
    "filters",
    "C-06",
    88,
    1,
    2,
    0.2,
    DOCKS,
  ),
  P(
    "filt_water",
    "Water softener resin, 25 L",
    "Purolite",
    "C100E",
    "filters",
    "C-07",
    96,
    1,
    1,
    0.1,
    ["ut_boiler_softener"],
    { unit: "bag" },
  ),
  // Lubricants (C-08 … C-10)
  P(
    "lube_grease",
    "Food-grade grease NSF H1, 400 g",
    "Klüber",
    "PARALIQ GA 351",
    "lubricants",
    "C-08",
    28,
    4,
    10,
    0.7,
    ["pl_rotor_gearbox", "pl_rotor", "pl_dispenser", "pl_exit_conveyor", "l1_infeed", "l1_outfeed"],
    { unit: "cartridge" },
  ),
  P(
    "lube_gear_oil",
    "Gear oil ISO VG 220",
    "Mobil",
    "SHC 630",
    "lubricants",
    "C-08",
    9.5,
    20,
    40,
    0.4,
    ["pl_rotor_gearbox", "l1_infeed_motor", "l1_outfeed_motor"],
    { unit: "L", each: 4 },
  ),
  P(
    "lube_chain",
    "Chain lubricant spray, 400 ml",
    "Interflon",
    "Food Lube",
    "lubricants",
    "C-09",
    16,
    6,
    12,
    0.5,
    ["l2_tf_chain", "pl_exit_conveyor", "wh_forklift_1_mast", "wh_forklift_2_mast"],
  ),
  P(
    "lube_comp_oil",
    "Compressor oil",
    "Atlas Copco",
    "Roto-Inject Fluid",
    "lubricants",
    "C-09",
    7.2,
    10,
    20,
    0.5,
    COMPRESSORS,
    {
      unit: "L",
      each: 5,
    },
  ),
  P(
    "lube_hyd_oil",
    "Hydraulic oil ISO VG 46",
    "Shell",
    "Tellus S2 MX 46",
    "lubricants",
    "C-10",
    6.8,
    20,
    40,
    0.3,
    [...DOCKS, "wh_forklift_1_mast", "wh_forklift_2_mast"],
    { unit: "L", each: 5 },
  ),
  // Consumables (C-11 … C-12)
  P(
    "cons_cleaner",
    "Foaming cleaner",
    "Ecolab",
    "Topax 66",
    "consumables",
    "C-11",
    11,
    10,
    30,
    0.5,
    ["ut_cip", "ut_cip_tanks", "pl_washing"],
    { unit: "L", each: 5 },
  ),
  P(
    "cons_gloves",
    "Nitrile gloves, box of 100",
    "Ansell",
    "TouchNTuff 92-600",
    "consumables",
    "C-11",
    14,
    4,
    8,
    0.4,
    [],
    {
      unit: "box",
    },
  ),
  P(
    "cons_tiewraps",
    "Cable ties 4.8×200 mm, bag of 100",
    "HellermannTyton",
    "T50R",
    "consumables",
    "C-12",
    6,
    3,
    6,
    0.3,
    [],
    {
      unit: "bag",
    },
  ),
  P(
    "cons_label_tape",
    "Label tape 12 mm, black on white",
    "Brother",
    "TZe-231",
    "consumables",
    "C-12",
    18,
    2,
    4,
    0.2,
    [],
  ),
];

/** Which shelves a work-order category reaches for (`null` = a preventive work order). */
const AFFINITY: Record<string, readonly DemoPartCategory[]> = {
  mechanical: ["bearings", "seals", "belts"],
  electrical: ["electrical", "sensors", "heaters"],
  pneumatic: ["pneumatics", "seals"],
  cleaning: ["consumables", "lubricants"],
  safety: ["electrical", "sensors", "consumables"],
  preventive: ["lubricants", "consumables", "filters", "belts"],
};

/**
 * The outcomes the demo shows on purpose (contracts §35): the heater cartridge goes to −1 (the
 * technicians took three, the shelf held two, no minimum set), the type J thermocouple and the exit
 * belt end below their minimums. Every other part ends at or above its minimum.
 */
export const DEMO_STOCK_OUTCOMES = {
  negative: "heater_cartridge",
  belowMinimum: ["tc_j", "belt_exit"],
} as const;

/** One stock alert the plan wrote (contracts §36), for the tests. */
export interface DemoStockAlert {
  /** The notification's id. */
  id: string;
  kind: StockAlertKind;
  part_key: string;
  /** The content key of the person told (`manager`, `admin`). */
  person_key: string;
  /** The op id of the movement that crossed the line. */
  movement_op_id: string;
}

export interface PartsPlanSummary {
  stock_alerts: DemoStockAlert[];
}

/** The people told about a stock alert (the site's managers and admins), never the actor. */
const STOCK_ALERT_LEADS = ["manager", "admin"] as const;

/** A movement the plan wrote, for the stock accounting behind the alerts. */
interface PlannedMove {
  part: DemoPart;
  at: number;
  delta: number;
  op_id: string;
  by: string;
  woId: string | null;
}

const PARENT = new Map(DEMO_ASSETS.map((a) => [a.key, a.parent]));

/** The asset and its parents up to the machine. */
function chainOf(assetKey: string): string[] {
  const out: string[] = [];
  let cursor: string | null | undefined = assetKey;
  while (cursor && !out.includes(cursor)) {
    out.push(cursor);
    cursor = PARENT.get(cursor);
  }
  return out;
}

/** Whether finished work on this asset with this category could have taken the part. */
function fitsWork(part: DemoPart, work: FinishedWork): boolean {
  const shelves = AFFINITY[work.category ?? "preventive"] ?? [];
  if (!shelves.includes(part.category)) return false;
  if (part.fits.length === 0) return true;
  const chain = chainOf(work.asset);
  return part.fits.some((key) => chain.includes(key));
}

/**
 * Plans the parts of the plant into `p` (contracts §35): the part categories and the catalog with
 * its compatibility at set-up (noon of the set-up day; no codes, so the authority numbers them
 * `P-0001…` in content order), what the finished work of the history took (a `consumption` on the
 * work order by its technician, `unit_cost_at` the catalog's cost), and the manager's opening
 * receipts on the third day — sized after the fact so every part but the three designated ones
 * ends at or above its minimum whatever the seed.
 */
export function planParts(p: Planner): PartsPlanSummary {
  const { base } = p;
  const manager = p.person("manager");
  const moves: PlannedMove[] = [];
  let t = p.localAt(-DEMO_SETUP_DAYS, 12);
  const tick = (): number => {
    t += 20_000;
    return t;
  };
  for (const c of DEMO_PART_CATEGORIES) {
    const at = tick();
    const id = p.id(at, `category|part|${c.key}`);
    p.partCategoryIds.set(c.key, id);
    p.step(at, create("category", id, at, { name: c.name, applies_to: "part" }));
  }
  const byKey = new Map<string, DemoPart>();
  for (const part of DEMO_PARTS) {
    byKey.set(part.key, part);
    const at = tick();
    const id = p.id(at, `part|${part.key}`);
    p.partIds.set(part.key, id);
    const ops = [
      create("part", id, at, {
        site_id: base.siteId,
        name: part.name,
        manufacturer: part.manufacturer,
        manufacturer_part_no: part.part_no,
        unit: part.unit,
        unit_cost: part.unit_cost,
        min_qty: part.min_qty,
        bin: part.bin,
        category_id: p.partCategoryIds.get(part.category),
      }),
    ];
    for (const fit of part.fits) {
      ops.push(
        create("part_compatibility", p.id(at, `compat|${part.key}|${fit}`), at, {
          site_id: base.siteId,
          part_id: id,
          asset_id: p.asset(fit),
        }),
      );
    }
    p.step(at, ...ops);
  }

  // What the finished work took from the shelf: at most two parts per work order, taken a little
  // before it was done, by its technician.
  const consumed = new Map<string, number>();
  const take = (part: DemoPart, work: FinishedWork, qty: number, note?: string): void => {
    // A little before it was done, never before the technician started on it.
    const at = Math.max(work.done - p.between(5, 40) * MIN, work.start + MIN);
    const id = p.next(at, "movement");
    // A fixed op id: the stock alerts of §36 derive their notices from it.
    const op_id = p.id(at, `movement_op|${id}`);
    p.step(at, {
      ...append("inventory_movement", id, at, work.tech, {
        site_id: base.siteId,
        part_id: p.partIds.get(part.key),
        storeroom_id: base.storeroomId,
        delta: -qty,
        reason: "consumption",
        work_order_id: work.woId,
        unit_cost_at: part.unit_cost,
        note,
      }),
      op_id,
    });
    moves.push({ part, at, delta: -qty, op_id, by: work.tech, woId: work.woId });
    consumed.set(part.key, (consumed.get(part.key) ?? 0) + qty);
  };
  const finished = [...p.finished].sort((a, b) => a.done - b.done || a.woId.localeCompare(b.woId));
  const usedOn = new Set<string>();
  for (const work of finished) {
    let taken = 0;
    for (const part of DEMO_PARTS) {
      if (taken >= 2 || !fitsWork(part, work)) continue;
      if (!p.rng.chance(part.use)) continue;
      take(part, work, part.each ?? 1);
      taken += 1;
      if (part.key === DEMO_STOCK_OUTCOMES.negative) usedOn.add(work.woId);
    }
  }
  // The heater cartridge: three taken in all (the shelf held two), on sealing work first.
  const cartridge = byKey.get(DEMO_STOCK_OUTCOMES.negative) as DemoPart;
  const sealing = finished.filter(
    (w) => !usedOn.has(w.woId) && chainOf(w.asset).includes("rcf100"),
  );
  const others = finished.filter(
    (w) => !usedOn.has(w.woId) && !chainOf(w.asset).includes("rcf100"),
  );
  for (const work of [...sealing, ...others]) {
    if ((consumed.get(cartridge.key) ?? 0) >= 3) break;
    take(cartridge, work, 1, "Zone failed again; last one on the shelf");
    usedOn.add(work.woId);
  }
  // The two parts that end below their minimum crossed it (contracts §36: the alert fires on the
  // crossing, so the opening must have been at or above it): at least enough takes for that,
  // on fitting work first, whatever the seed.
  for (const [key, least] of [
    ["tc_j", 2],
    ["belt_exit", 1],
  ] as const) {
    const part = byKey.get(key) as DemoPart;
    const fitting = finished.filter((w) => !usedOn.has(w.woId) && fitsWork(part, w));
    const rest = finished.filter((w) => !usedOn.has(w.woId) && !fitsWork(part, w));
    for (const work of [...fitting, ...rest]) {
      if ((consumed.get(key) ?? 0) >= least) break;
      take(part, work, part.each ?? 1);
      usedOn.add(work.woId);
    }
  }

  // The opening count on the third day: what the history will take plus what is meant to be left.
  let receiptAt = p.localAt(-DEMO_SETUP_DAYS + 3, 14);
  for (const part of DEMO_PARTS) {
    receiptAt += 20_000;
    const used = consumed.get(part.key) ?? 0;
    let qty: number;
    if (part.key === DEMO_STOCK_OUTCOMES.negative) qty = 2;
    else if (part.key === "tc_j") qty = used + 2;
    else if (part.key === "belt_exit") qty = used + 1;
    else qty = used + Math.max(part.opening, (part.min_qty ?? 0) + p.between(0, 2));
    const id = p.next(receiptAt, "movement");
    const op_id = p.id(receiptAt, `movement_op|${id}`);
    p.step(receiptAt, {
      ...append("inventory_movement", id, receiptAt, manager, {
        site_id: base.siteId,
        part_id: p.partIds.get(part.key),
        storeroom_id: base.storeroomId,
        delta: qty,
        reason: "receipt",
        unit_cost_at: part.unit_cost,
        note: "Opening stock",
      }),
      op_id,
    });
    moves.push({ part, at: receiptAt, delta: qty, op_id, by: manager, woId: null });
  }
  return { stock_alerts: planStockAlerts(p, moves) };
}

/**
 * The stock alerts of contracts §36 as the live rule would have written them: the movements of
 * every part replayed in commit order (`at`, then the order they were planned), a `stock_negative`
 * where the stock went below zero and a `stock_low` where it crossed below the minimum, one
 * notice each for the manager and the administrator (never the technician who took the part),
 * left unread so the bell shows them. Ids from the person's content key, not their id: the
 * administrator's comes from the first-run seed and differs per server, the ops must not; the
 * live rule's sweep knows the notice by `params.movement_op_id`.
 */
function planStockAlerts(p: Planner, moves: PlannedMove[]): DemoStockAlert[] {
  const out: DemoStockAlert[] = [];
  const byPart = new Map<string, Array<{ m: PlannedMove; index: number }>>();
  moves.forEach((m, index) => {
    const list = byPart.get(m.part.key) ?? [];
    list.push({ m, index });
    byPart.set(m.part.key, list);
  });
  for (const list of byPart.values()) {
    let running = 0;
    list.sort((a, b) => a.m.at - b.m.at || a.index - b.index);
    for (const { m } of list) {
      const before = running;
      running = Math.round((running + m.delta) * 1e6) / 1e6;
      const kinds = crossingsOf(before, running, m.part.min_qty);
      if (kinds.length === 0) continue;
      const at = m.at + 5_000;
      const partId = p.partIds.get(m.part.key) as string;
      for (const kind of kinds) {
        for (const who of STOCK_ALERT_LEADS) {
          const person = p.person(who);
          if (person === m.by) continue;
          const key = `notification|${kind}|${m.op_id}|${who}`;
          const id = p.id(at, key);
          p.step(at, {
            entity: "notification",
            entity_id: id,
            kind: "create",
            op_id: p.id(at, `${key}|op`),
            payload: {
              person_id: person,
              kind,
              entity: "part",
              entity_id: partId,
              params: {
                number: partToken(partId),
                title: m.part.name,
                stock: formatStock(running),
                unit: m.part.unit,
                minimum: m.part.min_qty === null ? null : formatStock(m.part.min_qty),
                wo_number: m.woId ? woToken(m.woId) : null,
                movement_op_id: m.op_id,
              },
              read_at: null,
              created_at: at,
              updated_at: at,
            },
          });
          out.push({ id, kind, part_key: m.part.key, person_key: who, movement_op_id: m.op_id });
        }
      }
    }
  }
  return out;
}
