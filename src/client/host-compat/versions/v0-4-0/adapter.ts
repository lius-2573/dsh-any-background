/**
 * DSH 0.4.0-rc.1, checked against the published @deepseek-ai packages.
 * MyPluginsWorkspace.tsx now puts each group under a scroll list. The
 * settings and native tab slots, AppFrame columns, dockkit markers and
 * MenuSurface material tokens still use the existing public contracts.
 * SearchResultItem.tsx moved out of Rows.tsx but kept its leading status slot.
 */
import {
  BASE_HEADER_SLOT_KEYS,
  DOCKKIT_SLIDERS,
  LAYERED_MENU_SURFACE_WITH_GROUP_HEADER,
  panelBlurRule,
  pluginPageFrostRule,
} from '../shared'
import type { HostAdapter, HostInfo } from '../types'

export function createAdapter(host: HostInfo): HostAdapter {
  return {
    id: '0.4.0-rc.1',
    channel: '0.4.0',
    host,
    panelFragments: () => ({ promotion: '', blur: panelBlurRule(DOCKKIT_SLIDERS) }),
    pluginPageRule: pluginPageFrostRule('[data-plugin-scroll-list]>[data-mine-group]'),
    menus: LAYERED_MENU_SURFACE_WITH_GROUP_HEADER,
    surface: { ownsSidebarGuideSurface: true, headerSlotKeys: BASE_HEADER_SLOT_KEYS },
  }
}
