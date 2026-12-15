// What every list's filters read besides its own rows (contracts §56): the asset and location
// trees (subtree picks and the pick lists) and the time zone of each site (due and period
// buckets on the site's calendar). Recomputed with the replica, once per version.

import { pmZone } from "@lkup/schema";
import { useMemo } from "react";
import { useLive } from "../../sync/replica.ts";
import { type AssetData, useAssetData } from "../assets.tsx";
import {
  assetOptions,
  locationOptions,
  type PlaceIndex,
  placeIndex,
  type TreeOption,
} from "./places.ts";

export interface ListContext {
  data: AssetData;
  places: PlaceIndex;
  assetOptions: TreeOption[];
  locationOptions: TreeOption[];
  zoneOf(siteId: string): string;
}

export function useListContext(): ListContext {
  const data = useAssetData();
  const sites = useLive("site");
  return useMemo(() => {
    const zones = new Map(sites.map((s) => [s.entity_id, pmZone(s.fields.timezone)]));
    return {
      data,
      places: placeIndex(data.assets, data.locations),
      assetOptions: assetOptions(data.sites, data.assets),
      locationOptions: locationOptions(data.sites, data.locations),
      zoneOf: (siteId: string) => zones.get(siteId) ?? "UTC",
    };
  }, [data, sites]);
}
