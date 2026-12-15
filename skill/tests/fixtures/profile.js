// Neutral synthetic profile used by the regression suites (not a real user's settings).
export const TEST_PROFILE = Object.freeze({
  job_title: 'системный аналитик',
  keywords: [
    'системный аналитик', 'system analyst', 'systems analyst',
    'product analyst', 'продуктовый аналитик',
    'бизнес-системный аналитик', 'fullstack analyst', 'фулстек аналитик',
    'аналитик данных', 'data analyst',
  ],
  experience_level: 'senior',
  geo_exclusions: ['RU-only'],
  role_exclusions: ['QA', 'тестировщик', 'DevOps', 'разработчик', 'программист', 'frontend', 'backend'],
  user_blockers_global: ['1С', '1C', 'SAP'],
  user_blockers_tech: [
    '1С', '1C', 'SAP',
    'Oracle APEX', 'Bitrix', 'Битрикс',
    'геймдев', 'game dev', 'gamedev',
  ],
});
