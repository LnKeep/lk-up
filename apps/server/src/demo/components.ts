// Component instances of the demo plant (contracts §37, §33): the positions of the owner's
// machine that hold a serial-numbered part, the instances installed in them, two spares in the
// workshop, and one replacement of the last 90 days under its work order. Content only; `plan.ts`
// places it (the positions after the content's assets, so the codes A-0001…A-0149 stay).

import type { DemoAsset, DemoWoCategory } from "./content.ts";

/** Positions added to RCF-100 for the components; each is a child of a sub-assembly of the machine. */
export const DEMO_POSITIONS: readonly DemoAsset[] = [
  {
    key: "pl_rotor_motor",
    name: "Index servo motor",
    kind: "position",
    location: "line1",
    parent: "pl_rotor",
    category: "controls",
    criticality: "high",
  },
  {
    key: "pl_sealer_1_tc",
    name: "Sealer 1 thermocouple",
    kind: "position",
    location: "line1",
    parent: "pl_sealing_1",
    category: "controls",
    criticality: "medium",
  },
  {
    key: "pl_sealer_2_tc",
    name: "Sealer 2 thermocouple",
    kind: "position",
    location: "line1",
    parent: "pl_sealing_2",
    category: "controls",
    criticality: "medium",
  },
];

export interface DemoComponent {
  key: string;
  serial: string;
  name: string;
  manufacturer?: string;
  model?: string;
  /** The position it was installed in when the plant was set up; null = a spare in the workshop. */
  position: string | null;
  note?: string;
}

/**
 * The instances: what sits in the positions of the machine (the dosing pump and the heaters are
 * positions of the content already), and the spares on the workshop shelf. `motor_b` is the spare
 * the replacement below takes; the two others stay spares.
 */
export const DEMO_COMPONENTS: readonly DemoComponent[] = [
  {
    key: "motor_a",
    serial: "MPL-2024-0118",
    name: "Servo motor MPL-B330P",
    manufacturer: "Allen-Bradley",
    model: "MPL-B330P-MJ72AA",
    position: "pl_rotor_motor",
  },
  {
    key: "pump_head_a",
    serial: "NM021-77104",
    name: "Pump head NEMO NM021",
    manufacturer: "Netzsch",
    model: "NM021BY01L06B",
    position: "pl_pump",
  },
  {
    key: "heater_1",
    serial: "HC-1140-0231",
    name: "Heater cartridge set, zones 1–4",
    manufacturer: "Watlow",
    model: "FIREROD 1140",
    position: "pl_heater_1",
  },
  {
    key: "heater_2",
    serial: "HC-1140-0232",
    name: "Heater cartridge set, zones 5–8",
    manufacturer: "Watlow",
    model: "FIREROD 1140",
    position: "pl_heater_2",
  },
  {
    key: "tc_1",
    serial: "K-3312-A",
    name: "Thermocouple type K",
    manufacturer: "Omega",
    model: "KMQSS-062G-6",
    position: "pl_sealer_1_tc",
  },
  {
    key: "tc_2",
    serial: "K-3312-B",
    name: "Thermocouple type K",
    manufacturer: "Omega",
    model: "KMQSS-062G-6",
    position: "pl_sealer_2_tc",
  },
  {
    key: "motor_b",
    serial: "MPL-2025-0042",
    name: "Servo motor MPL-B330P",
    manufacturer: "Allen-Bradley",
    model: "MPL-B330P-MJ72AA",
    position: null,
    note: "Workshop, shelf B-03",
  },
  {
    key: "motor_spare",
    serial: "MPL-2025-0043",
    name: "Servo motor MPL-B330P",
    manufacturer: "Allen-Bradley",
    model: "MPL-B330P-MJ72AA",
    position: null,
    note: "Workshop, shelf B-03",
  },
  {
    key: "heater_spare",
    serial: "HC-1140-0309",
    name: "Heater cartridge set, zones 1–4",
    manufacturer: "Watlow",
    model: "FIREROD 1140",
    position: null,
    note: "Workshop, shelf B-04",
  },
];

/**
 * The one replacement of the last 90 days (plan 4.3 item 5): the index servo motor, swapped for
 * the spare under a corrective work order the technician wrote; the old motor's page keeps its
 * serial as removed, the position's history holds both records.
 */
export const DEMO_REPLACEMENT = {
  position: "pl_rotor_motor",
  removed: "motor_a",
  installed: "motor_b",
  days_ago: 33,
  assignee: "tech_luis",
  category: "electrical" as DemoWoCategory,
  title: "Replace index servo motor",
  description:
    "The index servo motor trips the drive on overcurrent every few hundred cycles and the bearing is audible. Replace it with the spare from the workshop.",
  cause: "Servo motor bearing worn; drive overcurrent on index",
  action:
    "Replaced the index servo motor with the spare, re-tuned the drive, checked the home position",
  note: "Old motor to the vendor for a bearing rebuild",
} as const;
