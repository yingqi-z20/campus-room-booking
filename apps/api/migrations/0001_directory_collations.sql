-- ICU-equivalent keys (e.g. A-2 and A-02) tie, so the directory can break ties in catalog order.
CREATE COLLATION directory_code (provider = icu, locale = 'en-u-kn-true', deterministic = false);
--> statement-breakpoint
CREATE COLLATION directory_name_en (provider = icu, locale = 'en', deterministic = false);
--> statement-breakpoint
CREATE COLLATION directory_name_zh (provider = icu, locale = 'zh-CN-u-co-pinyin', deterministic = false);
