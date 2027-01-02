import { isBetaVersion } from '../../utils/compareVersions';
import { getPref } from '../../utils/prefs';

/**
 * Whether Settings offers the library access test and the failed Connect
 * report: in every beta, and elsewhere with the hidden preference.
 */
export function libraryReportsEnabled(): boolean {
    return getPref('libraryAccessTest') === true || isBetaVersion(Zotero.Beaver?.pluginVersion);
}
