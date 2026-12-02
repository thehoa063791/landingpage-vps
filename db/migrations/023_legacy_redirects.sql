-- Old addresses that src/routes/pages.js used to redirect in code move to the redirects table, so
-- Admin > Redirect lists them and they can be switched off like any other rule (src/siteSwitches.js).
-- Same targets, codes and query handling as the code had. A path that already has a rule is skipped.
insert into public.redirects (source, source_key, target, code, query_mode, enabled, position, group_name, title, note, created_by)
select v.source, v.source, v.target, 301, v.query_mode, true, 0, 'Hệ thống cũ', v.title,
       'Chuyển từ code (src/routes/pages.js) vào bảng redirect.', 'migration 023'
from (values
  ('/thank-you',                '/trading/learn',          'ignore', 'Trang cảm ơn cũ'),
  ('/workshop',                 '/hoc-trading',            'ignore', 'Workshop cũ'),
  ('/thank-you-workshop',       '/thank-you-hoc-trading',  'ignore', 'Cảm ơn workshop cũ'),
  ('/richlife-v2',              '/richlife',               'ignore', 'Richlife v2 cũ'),
  ('/richlife-v2/thank-you',    '/richlife/thank-you',     'ignore', 'Cảm ơn Richlife v2 cũ'),
  ('/thank-you-trading',        '/trading/learn',          'pass',   'Cảm ơn trading cũ'),
  ('/thank-you-free',           '/trading/learn',          'ignore', 'Cảm ơn free cũ'),
  ('/thank-you-dong-tien',      '/trading/learn',          'ignore', 'Cảm ơn Dòng Tiền cũ'),
  ('/thank-you-dongtien',       '/trading/learn',          'ignore', 'Cảm ơn Dòng Tiền cũ')
) as v(source, target, query_mode, title)
where not exists (select 1 from public.redirects r where r.source_key = v.source);
