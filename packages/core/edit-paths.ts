// Input keys under which file tools name their targets, compared after removing `_` and `-` and lowercasing.

/** Normalized `rawInput` keys that unambiguously name a single file/directory target (non-string values fail closed). */
export const EXPLICIT_SINGLE_PATH_KEYS: ReadonlySet<string> = new Set([
  "path", "filepath", "absolutepath", "targetfile", "targetpath", "directory", "directorypath", "dir",
  "searchpath", "searchdirectory", "file", "filename", "fileuri", "uri",
  "source", "sourcepath", "src", "from", "oldpath", "oldfile",
  "destination", "destinationpath", "dest", "dst", "to", "newpath", "newfile",
  "outputpath", "outputfile", "inputpath", "inputfile",
])

/** Normalized `rawInput` keys that name a list of file/directory targets. */
export const EXPLICIT_MULTI_PATH_KEYS: ReadonlySet<string> = new Set([
  "paths", "filepaths", "absolutepaths", "targetfiles", "targetpaths", "directories", "searchpaths", "files",
])

export const HEURISTIC_PATH_SUFFIX = /(?:path|paths|file|files|dir|dirs|directory|directories)$/
