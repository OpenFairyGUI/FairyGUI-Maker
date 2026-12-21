export type ParsedLayerTags = {
  cleanName: string
  merge: boolean
  ignore: boolean
  scale9: boolean
  raster: boolean
}

const TAG_MERGE = /(?:^|[\s_\-[])@merge(?=$|[\s_\-\]])/i
const TAG_IGNORE = /(?:^|[\s_\-[])@ignore(?=$|[\s_\-\]])/i
const TAG_SCALE9 = /(?:^|[\s_\-[])@9(?=$|[\s_\-\]])/i
const TAG_RASTER = /(?:^|[\s_\-[])@raster(?=$|[\s_\-\]])/i
const STRIP_TAGS = /(?:\s*\[?\s*@(?:merge|ignore|raster|9)\s*\]?)/gi

/**
 * Parses lightweight designer naming tags (`@merge`, `@ignore`, `@9`, `@raster`)
 * while keeping normal untagged PSD layers working with zero naming conventions.
 */
export function parseLayerNamingTags(rawName: string, respectNamingTags = true): ParsedLayerTags {
  const name = rawName ?? ""
  if (!respectNamingTags) {
    return {
      cleanName: name.trim() || "Layer",
      merge: false,
      ignore: false,
      scale9: false,
      raster: false,
    }
  }
  const merge = TAG_MERGE.test(name)
  const ignore = TAG_IGNORE.test(name)
  const scale9 = TAG_SCALE9.test(name)
  const raster = TAG_RASTER.test(name)
  const cleanName = name.replace(STRIP_TAGS, "").replace(/\s{2,}/g, " ").trim() || name.trim() || "Layer"
  return { cleanName, merge, ignore, scale9, raster }
}
