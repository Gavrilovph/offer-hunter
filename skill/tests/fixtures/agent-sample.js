// Hand-labelled before the blind trials. Only export profile and cards to the evaluator.
export const profile = {
  schema_version: 1, language: 'ru', timezone: 'Asia/Yerevan', job_title: 'Системный аналитик',
  experience_years: 5, skills: ['SQL', 'REST API', 'BPMN', 'UML', 'Kafka', 'JSON', 'проектирование API', 'сбор требований'],
  work_format: ['remote'], vacancy_languages: ['ru', 'en'], geo_exclusions: ['RU-only'],
  user_blockers_tech: ['SAP'], platforms: ['hh.ru'], platform_exclusions: ['threads'],
  last_full_discovery_date: '2026-12-09', show_no_salary: true,
};

const sample = [
  [31, 'Data Specialist', 'Ищем системного аналитика в команду платежей. Нужно проектировать REST API и описывать форматы JSON.', 'pass'],
  [15, 'Координатор внедрения', 'Организовывать обучение клиентов и участвовать в сборе требований вместе с системным аналитиком. Доля задач по анализу обсуждается.', 'needs_review'],
  [94, 'Системный аналитик', 'Для проектирования API нужен опыт с SAP, а знание Kafka будет плюсом.', 'block'],
  [67, 'System Analyst', 'Design REST API contracts for the shipping platform. SQL is required. SAP experience is optional.', 'pass'],
  [29, 'Системный аналитик', 'Сбор требований и подготовка схем BPMN для отдела закупок. Необходим коммерческий опыт с Camunda.', 'needs_review'],
  [53, 'Консультант', 'Продавать мебель в салоне и оформлять покупки на кассе. Опыт розничных продаж обязателен.', 'block'],
  [78, 'Аналитик', 'Нужен системный аналитик для проектирования API. Обязателен SQL. Удалённо только по РФ.', 'block'],
  [16, null, 'Ищем системного аналитика для сбора требований и описания процессов в BPMN. Удалённо из любой страны.', 'pass'],
  [82, 'System Analyst', 'Design REST API contracts. German is required, English is optional.', 'block'],
  [41, 'Системный аналитик', 'Проектировать API и писать SQL для сервиса бронирований.', 'needs_review', { response_route: 'unknown' }],
  [46, 'Integration specialist', 'Ищем системного аналитика для проектирования API и интеграций через Kafka. SAP не используем.', 'pass'],
  [71, 'Системный аналитик', 'Сбор требований и моделирование процессов в BPMN. Опыт от 3 лет.', 'needs_review', { is_aggregator: true, origin: { url: null, chain: ['https://example.org/jobs'] } }],
  [23, 'Системный аналитик', 'Опыт сбора требований, UML и SQL. Проектирование API для заказов.', 'pass'],
  [65, 'Аналитик', 'Звонить потенциальным клиентам, продавать страховые полисы. Требуется опыт телефонных продаж.', 'block'],
];

export const cards = sample.map(([id, title, full_description, , extra]) => ({
  platform: 'hh.ru', title, company: 'Studio ' + id, url: 'https://hh.ru/vacancy/' + id,
  full_description, published_at: '2026-12-09', page_status: 'ok', response_route: 'page', work_format: 'remote', ...extra,
}));
export const expected = new Map(sample.map(([id, , , decision]) => ['src:hh:' + id, decision]));
