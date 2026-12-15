// The shared corpus of contracts §72.5: a storeroom of 25 parts and 40 queries — typos, codes with
// and without dashes, manufacturer numbers — each with the part it must find. Both the device's
// fuzzy search (`apps/web/src/lib/search.ts`) and the server's FTS5 index
// (`apps/server/src/sync/parts-search.ts`) put the expected part in their top 3 for every query.

export interface CorpusPart {
  code: string;
  name: string;
  manufacturer: string;
  manufacturer_part_no: string;
  description: string | null;
  bin: string;
}

export const CORPUS_PARTS: readonly CorpusPart[] = [
  ["P-0001", "Ball bearing 6204-2RS", "SKF", "6204-2RSH", "Deep groove, sealed both sides", "A-01"],
  ["P-0002", "Ball bearing 6205-2RS", "SKF", "6205-2RSH", "Deep groove, sealed both sides", "A-02"],
  ["P-0003", "V-belt A42", "Gates", "A42", null, "B-01"],
  ["P-0004", "Timing belt HTD 8M-1200", "Gates", "8MGT-1200-30", "30 mm wide", "B-02"],
  ["P-0005", "Hydraulic filter element", "Parker", "937399Q", "10 micron", "C-01"],
  ["P-0006", "Air filter cartridge", "Donaldson", "P181052", "Compressor intake", "C-02"],
  ["P-0007", "Proximity sensor M18", "Sick", "IME18-08BPSZC0S", "Inductive, PNP", "D-01"],
  ["P-0008", "Photoelectric sensor", "Banner", "QS18VN6DVS", "Diffuse, NPN", "D-02"],
  ["P-0009", "Contactor 3-pole 24VDC", "Siemens", "3RT2026-1BB40", null, "E-01"],
  ["P-0010", "Circuit breaker 16A", "Schneider", "A9F74216", "C curve", "E-02"],
  ["P-0011", "Mechanical seal 35mm", "John Crane", "T21-35", "Pump shaft seal", "F-01"],
  ["P-0012", "O-ring kit metric", "Parker", "ORK-METRIC-382", "382 pieces", "F-02"],
  ["P-0013", "Gear motor 0.75 kW", "SEW Eurodrive", "R37DRN80M4", null, "G-01"],
  ["P-0014", "Conveyor roller 50mm", "Interroll", "1700-50-600", "Galvanised tube", "G-02"],
  ["P-0015", "Solenoid valve 5/2", "Festo", "VUVS-L20-M52", "24 V DC coil", "H-01"],
  ["P-0016", "Pneumatic cylinder 32x100", "Festo", "DSBC-32-100-PPVA", null, "H-02"],
  ["P-0017", "Grease cartridge EP2", "Mobil", "Mobilux EP 2", "400 g", "J-01"],
  ["P-0018", "Hydraulic oil ISO 46", "Shell", "Tellus S2 MX 46", "20 L pail", "J-02"],
  ["P-0019", "Encoder incremental 1024", "Kubler", "8.5020.0010.1024", null, "K-01"],
  ["P-0020", "Variable frequency drive 2.2 kW", "ABB", "ACS580-01-05A7-4", null, "K-02"],
  ["P-0021", "Thermocouple type K", "Omega", "KMQSS-125G-6", null, "L-01"],
  ["P-0022", "Pressure gauge 0-10 bar", "WIKA", "213.53.063", "Glycerine filled", "L-02"],
  ["P-0023", "Chain sprocket 40B", "Tsubaki", "RS40-1-18T", "18 teeth", "M-01"],
  ["P-0024", "Roller chain 40-1", "Tsubaki", "RS40-1-RP", "3 m", "M-02"],
  ["P-0025", "Coupling insert spider", "Lovejoy", "L-100", null, "M-03"],
].map(([code, name, manufacturer, manufacturer_part_no, description, bin]) => ({
  code: code as string,
  name: name as string,
  manufacturer: manufacturer as string,
  manufacturer_part_no: manufacturer_part_no as string,
  description: description ?? null,
  bin: bin as string,
}));

/** `[query, the code of the part it must find]`. */
export const CORPUS_QUERIES: readonly (readonly [string, string])[] = [
  // typos in the names
  ["berring", "P-0001"],
  ["timming belt", "P-0004"],
  ["hydralic filter", "P-0005"],
  ["air filtr", "P-0006"],
  ["proximty sensor", "P-0007"],
  ["photoelectrc", "P-0008"],
  ["contacter", "P-0009"],
  ["circut breaker", "P-0010"],
  ["mechanicl seal", "P-0011"],
  ["oring kit", "P-0012"],
  ["gearmotor", "P-0013"],
  ["conveyer roller", "P-0014"],
  ["selenoid valve", "P-0015"],
  ["pnuematic cylinder", "P-0016"],
  ["grease cartrige", "P-0017"],
  ["telus", "P-0018"],
  ["incremental encodr", "P-0019"],
  ["frequncy drive", "P-0020"],
  ["thermocuple", "P-0021"],
  ["presure gauge", "P-0022"],
  ["coupling spyder", "P-0025"],
  // codes with and without dashes
  ["6204 2rs", "P-0001"],
  ["62042rs", "P-0001"],
  ["6204-2RS", "P-0001"],
  ["6205 2rs", "P-0002"],
  ["p0007", "P-0007"],
  ["P-0023", "P-0023"],
  ["RS40-1", "P-0024"],
  ["dsbc 32 100", "P-0016"],
  // manufacturer numbers
  ["3RT2026", "P-0009"],
  ["3rt2026-1bb40", "P-0009"],
  ["A9F74216", "P-0010"],
  ["R37DRN80M4", "P-0013"],
  ["ACS580", "P-0020"],
  ["937399Q", "P-0005"],
  ["mobilux", "P-0017"],
  // plain words, for the record
  ["solenoid valv", "P-0015"],
  ["hydraulic oil 46", "P-0018"],
  ["sprocket 40b", "P-0023"],
  ["lovejoy", "P-0025"],
];
