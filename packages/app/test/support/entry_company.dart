// A small made-up company as hq answers for it, in two moments: when he left, and hours later. Plain JSON and no
// Flutter, so the entry tests and a local server for a browser recording show the same thing.
class EntryCompany {
  EntryCompany(this.now);

  /// The company's clock, in ms: he comes in now.
  final int now;

  /// Hours passed: a question was answered on another device, a task finished, a new one opened, messages came.
  bool later = false;
  int seq = 9000;

  int _ago(int minutes) => now - minutes * 60000;

  Map<String, dynamic> _who(String id, String name, String title, {String? project, String? task, String status = 'working', String gender = 'm', bool lead = false}) => {
    'id': id, 'name': name, 'title': title, 'symbol': '', 'gender': gender,
    'team': project == null ? 'management' : lead ? project : id,
    'team_kind': project == null ? 'permanent' : lead ? 'project' : 'task',
    'project': project, 'reports_to': project == null ? null : 'mika', 'lifecycle': lead ? 'lead' : 'ephemeral',
    'status': status, 'last_seen_at': _ago(5),
    if (task != null) 'current_task': {'title': task},
  };

  late final _projects = [
    {'id': 'orchard', 'name': 'Orchard', 'status': 'active', 'team': 'orchard'},
    {'id': 'field', 'name': 'יומן שטח', 'status': 'active', 'team': 'field'},
    {'id': 'reader', 'name': 'קורא', 'status': 'active', 'team': 'reader'},
  ];

  List<Map<String, dynamic>> get _open => [
    if (!later) {'id': 1, 'title': 'ייצוא לקובץ', 'project': 'orchard', 'worker': 'w1', 'state': 'running', 'since': _ago(80)},
    {'id': 2, 'title': 'חיפוש ביומן', 'project': 'field', 'worker': 'tamar', 'state': later ? 'running' : 'waiting_for_you', 'since': _ago(60)},
    {'id': 3, 'title': 'כניסה עם מספר טלפון', 'project': 'field', 'worker': 'w2', 'state': 'running', 'since': _ago(180)},
    {'id': 4, 'title': 'טעינה מהירה יותר', 'project': 'field', 'worker': 'w3', 'state': 'running', 'since': _ago(20)},
    {'id': 5, 'title': 'מצב כהה', 'project': 'orchard', if (later) 'worker': 'w1', 'state': later ? 'running' : 'queued', if (!later) 'position': 1, if (later) 'since': _ago(9)},
    if (later) {'id': 6, 'title': 'סדר חדש ברשימה', 'project': 'reader', 'state': 'queued', 'position': 1},
  ];

  List<Map<String, dynamic>> get _pipeline => [
    for (final t in _open)
      {
        'id': t['id'], 'title': t['title'], 'project': t['project'], 'worker': t['worker'], 'opened_by': 'gal',
        'state': t['state'] == 'queued' ? 'queued' : 'running', 'stage': t['id'] == 3 ? 'review' : 'development',
        'started_at': t['since'],
        if (t['id'] == 2 && !later) 'requests': [{'id': 12, 'kind': 'ask', 'title': 'לחפש גם ברשומות ישנות?', 'asked_by': 'tamar', 'task': 2, 'ref': 'ask-1'}],
        if (t['id'] == 3) 'prs': [{'url': 'https://github.com/o/r/pull/41', 'state': 'OPEN', 'checked_at': 1}],
      },
    {'id': 7, 'title': 'רשימת קניות משותפת', 'project': 'reader', 'opened_by': 'oren', 'state': 'proposal', 'stage': 'proposal'},
    if (later) {'id': 1, 'title': 'ייצוא לקובץ', 'project': 'orchard', 'worker': 'w1', 'opened_by': 'gal', 'state': 'done', 'stage': 'approval', 'outcome': 'done', 'awaiting': 'deploy', 'awaiting_at': _ago(12), 'updated_at': _ago(12)},
  ];

  List<Map<String, dynamic>> get _inbox => [
    {'id': 11, 'kind': 'go', 'state': 'open', 'action': 'release', 'from_identity': 'gal', 'title': 'GO', 'headline': 'תזכורת שקטה בבוקר', 'body': 'עבר סקירה ובדיקה. נשאר רק האישור לשחרור.', 'created_at': _ago(50)},
    if (!later) {'id': 12, 'kind': 'ask', 'state': 'open', 'blocking': true, 'ref': 'ask-1', 'from_identity': 'tamar', 'title': 'שאלה', 'headline': 'לחפש גם ברשומות ישנות?', 'body': '', 'created_at': _ago(35)},
  ];

  Map<String, dynamic> _msg(String id, String from, String body, int at, {String to = 'owner', String state = 'handled'}) =>
      {'id': id, 'from_identity': from, 'to_identity': to, 'kind': 'text', 'body': body, 'created_at': at, 'state': state, 'priority': 'next'};

  static const _said = [
    'בדקתי את המסך הראשון. הכול במקום.', 'יש עוד שני דברים קטנים לסדר ברשימה.', 'סידרתי את שניהם, אפשר להסתכל.',
    'התחלתי לעבוד על החיפוש. אעדכן כשיהיה מה לראות.', 'החיפוש מוצא גם לפי תאריך.', 'נשאר לבדוק בטלפון קטן.',
  ];
  List<Map<String, dynamic>> _chat(String id) => [
    if (later && id == 'gal') ...[
      _msg('m-new2', 'gal', 'והתחלנו את המצב הכהה.', _ago(8), state: 'delivered'),
      _msg('m-new1', 'gal', 'הייצוא לקובץ מוכן ומחכה לשחרור.', _ago(12), state: 'delivered'),
    ],
    for (var i = 0; i < 40; i++)
      i.isEven ? _msg('m-$id-$i', id, _said[i ~/ 2 % _said.length], _ago(55 + i * 4)) : _msg('m-$id-$i', 'owner', 'תודה, תמשיכו.', _ago(55 + i * 4), to: id),
  ];

  /// What hq answers to a GET; null: 404.
  Object? get(String path, Map<String, String> q) => switch (path) {
    '/api/board' => {
      'identities': [
        _who('mika', 'מיקה', 'המנהלת הראשית', gender: 'f', lead: true),
        _who('gal', 'גל', 'מנהל הפרויקט', project: 'orchard', lead: true),
        _who('tamar', 'תמר', 'מנהלת הפרויקט', project: 'field', gender: 'f', lead: true, status: later ? 'working' : 'waiting'),
        _who('oren', 'אורן', 'מנהל הפרויקט', project: 'reader', lead: true, status: 'resting'),
        _who('w1', 'נטע', 'מפתחת', project: 'orchard', gender: 'f', task: later ? 'מצב כהה' : 'ייצוא לקובץ'),
        _who('w2', 'עומר', 'מפתח', project: 'field', task: 'כניסה עם מספר טלפון'),
        _who('w3', 'שקד', 'מפתחת', project: 'field', gender: 'f', task: 'טעינה מהירה יותר'),
      ],
      'tasks': [
        {'id': 8, 'title': 'כפתור שמירה', 'project': 'field', 'state': 'done', 'identity': 'w2', 'updated_at': _ago(200), 'summary': 'הכפתור שומר גם בלי רשת'},
        if (later) {'id': 1, 'title': 'ייצוא לקובץ', 'project': 'orchard', 'state': 'done', 'identity': 'w1', 'updated_at': _ago(12), 'summary': 'אפשר לייצא את הרשימה לקובץ'},
      ],
      'projects': _projects, 'open_tasks': _open, 'awaiting': [], 'asked': [], 'manager': 'mika', 'owner_language': 'he',
    },
    '/api/inbox' => {'items': _inbox},
    '/api/asks' => {'asks': [if (!later) {'id': 'ask-1', 'state': 'open', 'blocking': true, 'question': 'ההמלצה: כן. לא תמיד זוכרים מה נשמר ומתי.', 'headline': 'לחפש גם ברשומות ישנות?', 'options': ['כן, גם בישנות', 'רק בחדשות']}]},
    '/api/toggles' => {'toggles': [for (final k in ['new-design', 'workspace-term', 'names-managers-only', 'talk-managers-only']) {'key': k, 'enabled': true, 'manual': false, 'description': k, 'updated_at': 0}]},
    '/api/tasks' => {'pipeline': _pipeline},
    '/api/org/tree' => {'people': [for (final w in ['w1', 'w2', 'w3']) {'id': w, 'name': w, 'title': 'מפתחת', 'project': 'field', 'active': 1, 'tasks': []}]},
    '/api/messages' when q['identity'] == 'owner' => {'messages': [for (final c in ['gal', 'tamar', 'mika', 'w2']) ..._chat(c)]..sort((a, b) => (b['created_at'] as int).compareTo(a['created_at'] as int))},
    '/api/messages' => {'messages': _chat(q['identity']!)},
    '/api/events' => {'events': []},
    '/api/conversations' => {'conversations': [for (final c in ['gal', 'tamar', 'mika', 'w2']) {'identity': c, 'unread': later && c == 'gal' ? 2 : 0, 'read_at': _ago(40)}]},
    '/api/seen' => {'seen': {'status': _ago(240), 'chats': _ago(240)}},
    '/api/estimates' => {'estimates': []},
    '/api/setup' => {'pending': false},
    _ => null,
  };

  /// The events a reconnect replays: hours of them, each one its own message on the socket.
  List<Map<String, dynamic>> replay() => !later ? const [] : [
    {'type': 'message.new', 'identity': 'gal', 'data': _chat('gal')[1]},
    {'type': 'message.new', 'identity': 'gal', 'data': _chat('gal')[0]},
    {'type': 'ask.answered', 'identity': 'tamar', 'data': {'id': 'ask-1'}},
    {'type': 'task.state', 'identity': 'w1', 'data': {'id': 1, 'state': 'done'}},
    {'type': 'tasks.progress', 'data': {}},
  ];
}
