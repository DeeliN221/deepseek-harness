/** Agent teamwork Web dictionaries. */

/** Locale namespace owned by the Agent teamwork Web UI. */
export const NS = 'agent-team'

/** Simplified Chinese dictionary and key source. */
export const zh = {
  'command.title': '智能体团队协作',
  'command.running': '执行中',
  'command.done': '已完成',
  'command.failed': '执行失败',
  'command.failedReason': '执行失败：{reason}',
  failure: '任务记录无效：{message}',
  tasks: '共享任务',
  owner: '负责人',
  unowned: '未分配',
  'hover.owner': '负责人：{name}',
  blocked: '被依赖阻塞',
  'status.pending': '待处理',
  'status.in_progress': '进行中',
  'status.completed': '已完成',
} satisfies Record<string, string>

/** Agent teamwork locale key union. */
export type TeamKey = keyof typeof zh

/** English dictionary checked against the Chinese key set. */
export const en = {
  'command.title': 'Agent teamwork',
  'command.running': 'Running',
  'command.done': 'Completed',
  'command.failed': 'Failed',
  'command.failedReason': 'Failed: {reason}',
  failure: 'Invalid persisted task record: {message}',
  tasks: 'Shared tasks',
  owner: 'Owner',
  unowned: 'Unowned',
  'hover.owner': 'Owner: {name}',
  blocked: 'Blocked by dependencies',
  'status.pending': 'Pending',
  'status.in_progress': 'In progress',
  'status.completed': 'Completed',
} satisfies Record<TeamKey, string>

/** Japanese copy, checked against the English keys. */
export const ja = {
  'command.title': 'エージェント連携',
  'command.running': '実行中',
  'command.done': '完了',
  'command.failed': '実行失敗',
  'command.failedReason': '実行失敗: {reason}',
  'failure': '保存されたタスクレコードが無効です: {message}',
  'tasks': '共有タスク',
  'owner': 'オーナー',
  'unowned': 'オーナーなし',
  'hover.owner': '担当：{name}',
  'blocked': '依存関係によりブロック中',
  'status.pending': '保留中',
  'status.in_progress': '進行中',
  'status.completed': '完了',
} satisfies Record<keyof typeof en, string>

/** Spanish dictionary, checked against the English keys. */
export const es = {
  'command.title': 'Colaboración entre agentes',
  'command.running': 'En ejecución',
  'command.done': 'Completado',
  'command.failed': 'Error',
  'command.failedReason': 'Error: {reason}',
  failure: 'Registro de tarea persistente no válido: {message}',
  tasks: 'Tareas compartidas',
  owner: 'propietario',
  unowned: 'Sin dueño',
  'hover.owner': 'Responsable: {name}',
  blocked: 'Bloqueado por dependencias',
  'status.pending': 'Pendiente',
  'status.in_progress': 'En progreso',
  'status.completed': 'Completado',
} satisfies Record<keyof typeof en, string>

/** French dictionary, checked against the English keys. */
export const fr = {
  'command.title': 'Collaboration entre agents',
  'command.running': 'En cours',
  'command.done': 'Terminé',
  'command.failed': 'Échec',
  'command.failedReason': 'Échec : {reason}',
  failure: 'Enregistrement de tâche persistant non valide : {message}',
  tasks: 'Tâches partagées',
  owner: 'Propriétaire',
  unowned: 'Sans propriétaire',
  'hover.owner': 'Responsable : {name}',
  blocked: 'Bloqué par les dépendances',
  'status.pending': 'En attente',
  'status.in_progress': 'En cours',
  'status.completed': 'Terminé',
} satisfies Record<keyof typeof en, string>

/** German dictionary, checked against the English keys. */
export const de = {
  'command.title': 'Agentenzusammenarbeit',
  'command.running': 'Wird ausgeführt',
  'command.done': 'Abgeschlossen',
  'command.failed': 'Fehlgeschlagen',
  'command.failedReason': 'Fehlgeschlagen: {reason}',
  failure: 'Ungültiger gespeicherter Aufgabeneintrag: {message}',
  tasks: 'Geteilte Aufgaben',
  owner: 'Besitzer',
  unowned: 'Unbesessen',
  'hover.owner': 'Zuständig: {name}',
  blocked: 'Blockiert durch Abhängigkeiten',
  'status.pending': 'Ausstehend',
  'status.in_progress': 'In Bearbeitung',
  'status.completed': 'Abgeschlossen',
} satisfies Record<keyof typeof en, string>

/** Russian dictionary, checked against the English keys. */
export const ru = {
  'command.title': 'Совместная работа агентов',
  'command.running': 'Выполняется',
  'command.done': 'Завершено',
  'command.failed': 'Ошибка',
  'command.failedReason': 'Ошибка: {reason}',
  failure: 'Недопустимая сохранённая запись задачи: {message}',
  tasks: 'Общие задачи',
  owner: 'Владелец',
  unowned: 'Невладеющий',
  'hover.owner': 'Ответственный: {name}',
  blocked: 'Заблокировано зависимостями',
  'status.pending': 'Ожидается',
  'status.in_progress': 'В процессе',
  'status.completed': 'Завершено',
} satisfies Record<keyof typeof en, string>

/** Portuguese dictionary, checked against the English keys. */
export const pt = {
  'command.title': 'Colaboração entre agentes',
  'command.running': 'Em execução',
  'command.done': 'Concluído',
  'command.failed': 'Falha',
  'command.failedReason': 'Falha: {reason}',
  failure: 'Registro de tarefa persistente inválido: {message}',
  tasks: 'Tarefas compartilhadas',
  owner: 'Proprietário',
  unowned: 'Sem dono',
  'hover.owner': 'Responsável: {name}',
  blocked: 'Bloqueado por dependências',
  'status.pending': 'Pendente',
  'status.in_progress': 'Em andamento',
  'status.completed': 'Concluído',
} satisfies Record<keyof typeof en, string>
