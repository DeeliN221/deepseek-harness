/** Copy for the release position row. */
export const en = {
  title: 'Release version',
  description: 'Which release set this device runs, and what it ran before.',
  current: 'Running',
  previous: 'Rollback target',
  none: 'Never switched from this panel',
  verified: 'verified',
  unverified: 'not verified here',
  rejected: 'unusable sets',
  corrupt: 'unreadable history lines',
  loading: 'Reading release position…',
  failed: 'Could not read the release position',
}

/** Chinese copy, checked against the English keys. */
export const zh: Record<keyof typeof en, string> = {
  title: '发布版本',
  description: '本机正在运行的发布集合，以及它的上一个版本。',
  current: '当前',
  previous: '回退目标',
  none: '尚未从此面板切换过',
  verified: '已验证',
  unverified: '本机未验证',
  rejected: '不可用集合',
  corrupt: '无法解析的历史行',
  loading: '正在读取发布位置…',
  failed: '无法读取发布位置',
}
