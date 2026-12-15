// Contracts §95.1: each module's name and its one line for Settings → Modules and the page a
// module turned off leaves behind. Words through lingui (EN + ES).

import { useLingui } from "@lingui/react/macro";
import type { OrgModule } from "@lkup/schema";

export interface ModuleWords {
  /** The module's name, as the menu or Settings names it. */
  name: string;
  /** What it adds, in one line. */
  line: string;
}

export function useModuleWords(): Readonly<Record<OrgModule, ModuleWords>> {
  const { t } = useLingui();
  return {
    pm: {
      name: t`Preventive maintenance`,
      line: t`PM schedules by calendar or meter that make work orders on time.`,
    },
    procedures: {
      name: t`Procedures`,
      line: t`A library of step-by-step checklists to attach to work orders and PM.`,
    },
    meters: {
      name: t`Meters`,
      line: t`Hour and counter readings on machines and work orders, with their trend.`,
    },
    documents: {
      name: t`Documents`,
      line: t`Manuals, drawings and files with revisions, linked to machines and work orders.`,
    },
    parts: {
      name: t`Parts`,
      line: t`The storeroom: the parts catalog, stock, parts used on work orders, spare parts of machines.`,
    },
    teams: {
      name: t`Teams`,
      line: t`Groups of people a work order can be assigned to.`,
    },
    approvals: {
      name: t`Approvals`,
      line: t`Work orders above an amount wait for a manager's approval before they start; off clears the amount.`,
    },
    vendors: {
      name: t`Vendors`,
      line: t`Who sells and services your machines and parts, with contacts and warranties.`,
    },
    certifications: {
      name: t`Skills and certificates`,
      line: t`What people are certified for, and the skills a work order requires.`,
    },
    shifts: {
      name: t`Shifts`,
      line: t`When people work: shifts and who is on which.`,
    },
    stations: {
      name: t`Stations`,
      line: t`A shared tablet at a line where people sign in with their PIN.`,
    },
    asset_templates: {
      name: t`Asset templates`,
      line: t`Machines you add again and again, with their PM and parts.`,
    },
    tools: {
      name: t`Tools`,
      line: t`Hand tools lent out from the crib: who has which tool, since when, and what is overdue.`,
    },
    people_reports: {
      name: t`People reports`,
      line: t`Labour by person and day, technician load and the technician rows of «Did it help?» in Reports.`,
    },
  };
}
