CREATE OR REPLACE FUNCTION public.refresh_reverse_securities(stock_ids text[] DEFAULT NULL::text[])
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'public', 'pg_temp'
 SET jit TO 'off'
AS $function$
DECLARE k text;
BEGIN
 IF stock_ids IS NULL THEN PERFORM pg_advisory_xact_lock(hashtextextended('reverse-securities',0));
 ELSE FOR k IN SELECT unnest(stock_ids) ORDER BY 1 LOOP PERFORM pg_advisory_xact_lock(hashtextextended('reverse-security:'||k,0)); END LOOP; END IF;
 DELETE FROM reverse_current_securities WHERE stock_ids IS NULL OR id=ANY(stock_ids);
 INSERT INTO reverse_current_securities WITH active AS MATERIALIZED (
 SELECT id,upper(yahoo_symbol) ticker,country,exchange,company_name name,company_name_zh,
 regexp_replace(upper(yahoo_symbol),'\.[A-Z]+$','') bare,
 count(*) OVER(PARTITION BY regexp_replace(upper(yahoo_symbol),'\.[A-Z]+$',''))=1 bare_unique FROM stocks WHERE is_active
), links AS MATERIALIZED (
 SELECT l.stock_id,l.security_id,q.name,q.name_en FROM stock_security_links l JOIN securities q ON q.id=l.security_id WHERE l.verification_status LIKE 'VERIFIED%'
), identity_names AS MATERIALIZED (
 SELECT id stock_id,lower(regexp_replace(n,'[^[:alnum:]]','','g')) n FROM active CROSS JOIN LATERAL unnest(ARRAY[name,company_name_zh]) n
 UNION SELECT stock_id,lower(regexp_replace(n,'[^[:alnum:]]','','g')) FROM links CROSS JOIN LATERAL unnest(ARRAY[name,name_en]) n
), aliases AS MATERIALIZED (
 SELECT * FROM identity_names WHERE stock_ids IS NULL OR stock_id=ANY(stock_ids)
 UNION SELECT l.stock_id,lower(regexp_replace(h.holding_name,'[^[:alnum:]]','','g')) FROM etf_holdings h JOIN links l ON l.security_id=h.security_id JOIN active a ON a.id=l.stock_id
 WHERE (stock_ids IS NULL OR a.id=ANY(stock_ids)) AND h.holding_type='EQUITY' AND CASE upper(coalesce(h.country,'')) WHEN 'TAIWAN' THEN 'TW' WHEN '台灣' THEN 'TW' WHEN 'CHINA' THEN 'CN' WHEN '中國' THEN 'CN' WHEN 'HONG KONG' THEN 'HK' WHEN '香港' THEN 'HK' WHEN 'UNITED STATES' THEN 'US' WHEN '美國' THEN 'US' WHEN 'JAPAN' THEN 'JP' WHEN '日本' THEN 'JP' WHEN 'SOUTH KOREA' THEN 'KR' WHEN '韓國' THEN 'KR' WHEN 'NETHERLANDS' THEN 'NL' ELSE upper(coalesce(h.country,'')) END=a.country
), ambiguity AS (SELECT n,count(DISTINCT stock_id) c,min(stock_id) stock_id FROM identity_names GROUP BY n), names AS (
 SELECT a.stock_id,array_agg(DISTINCT a.n) names,
 coalesce(array_agg(DISTINCT a.n) FILTER (WHERE b.n IS NULL OR (b.c=1 AND b.stock_id=a.stock_id)),'{}') unique_names
 FROM aliases a LEFT JOIN ambiguity b ON b.n=a.n WHERE a.n IS NOT NULL AND a.n<>'' GROUP BY a.stock_id
), sec AS (SELECT stock_id,array_agg(DISTINCT security_id) security_ids FROM links GROUP BY stock_id)
SELECT a.id,a.ticker,a.country,a.exchange,a.name,a.bare,a.bare_unique,
 coalesce(s.security_ids,'{}') security_ids,coalesce(n.names,'{}') names,coalesce(n.unique_names,'{}') unique_names
FROM active a LEFT JOIN sec s ON s.stock_id=a.id LEFT JOIN names n ON n.stock_id=a.id
WHERE stock_ids IS NULL OR a.id=ANY(stock_ids);
END $function$
