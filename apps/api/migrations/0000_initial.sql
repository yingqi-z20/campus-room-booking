-- btree_gist supports the booking exclusion constraint. pg_trgm supports search.
CREATE EXTENSION IF NOT EXISTS btree_gist;
--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint
-- STABLE lets queries use app_now() as an index scan bound.
-- Test databases replace the function to control time.
CREATE FUNCTION app_now() RETURNS timestamptz
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT clock_timestamp() $$;
--> statement-breakpoint

-- Tables, foreign keys and indexes from src/db/schema.ts.
CREATE TABLE "admin_roles" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"department_id" uuid,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	CONSTRAINT "admin_roles_user_department" UNIQUE NULLS NOT DISTINCT("user_id","department_id")
);
--> statement-breakpoint
CREATE TABLE "attendance_events" (
	"id" uuid PRIMARY KEY NOT NULL,
	"booking_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"actor_id" uuid,
	"note" text,
	"created_at" timestamp with time zone DEFAULT app_now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "audit_log" (
	"id" uuid PRIMARY KEY NOT NULL,
	"actor_id" uuid,
	"ip" "inet",
	"request_id" text,
	"action" text NOT NULL,
	"target_type" text,
	"target_id" text,
	"room_id" uuid,
	"department_id" uuid,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT app_now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "auth_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"binding_hash" text NOT NULL,
	"nonce" text NOT NULL,
	"code_verifier" text NOT NULL,
	"return_to" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "booking_batches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"request_hash" text NOT NULL,
	"purpose" text NOT NULL,
	"attendees" integer NOT NULL,
	"result" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	CONSTRAINT "booking_batches_userId_idempotencyKey_unique" UNIQUE("user_id","idempotency_key"),
	CONSTRAINT "booking_batches_attendees" CHECK ("booking_batches"."attendees" between 1 and 100000)
);
--> statement-breakpoint
CREATE TABLE "booking_restrictions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"source" text NOT NULL,
	"note" text,
	"created_by" uuid,
	"lifted_at" timestamp with time zone,
	"lifted_by" uuid,
	"lift_note" text,
	"created_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	CONSTRAINT "booking_restrictions_range" CHECK ("booking_restrictions"."starts_at" < "booking_restrictions"."ends_at"),
	CONSTRAINT "booking_restrictions_source" CHECK ("booking_restrictions"."source" in ('auto', 'manual'))
);
--> statement-breakpoint
CREATE TABLE "bookings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"batch_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"room_id" uuid NOT NULL,
	"day" date NOT NULL,
	"start_min" integer NOT NULL,
	"end_min" integer NOT NULL,
	"starts_at" timestamp with time zone NOT NULL,
	"ends_at" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"attendees" integer NOT NULL,
	"decided_at" timestamp with time zone,
	"decided_by" uuid,
	"outcome_reason" text,
	"outcome_note" text,
	"checkin_mode" text DEFAULT 'none' NOT NULL,
	"checkin_opens_at" timestamp with time zone,
	"checkin_closes_at" timestamp with time zone,
	"attendance" text,
	"checked_in_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	CONSTRAINT "bookings_status" CHECK ("bookings"."status" in ('pending', 'approved', 'rejected', 'cancelled', 'revoked', 'expired')),
	CONSTRAINT "bookings_span" CHECK ("bookings"."start_min" >= 0 and "bookings"."end_min" <= 1440 and "bookings"."start_min" < "bookings"."end_min"),
	CONSTRAINT "bookings_attendance" CHECK ("bookings"."attendance" in ('expected', 'checked_in', 'no_show', 'excused')),
	CONSTRAINT "bookings_checkin_mode" CHECK ("bookings"."checkin_mode" in ('none', 'app', 'qr')),
	CONSTRAINT "bookings_checkin_consistent" CHECK (("bookings"."checkin_mode" = 'none') = ("bookings"."attendance" is null)
        and ("bookings"."checkin_mode" = 'none') = ("bookings"."checkin_closes_at" is null))
);
--> statement-breakpoint
CREATE TABLE "buildings" (
	"id" uuid PRIMARY KEY NOT NULL,
	"campus_id" uuid NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"name_en" text,
	"sort" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	CONSTRAINT "buildings_code_unique" UNIQUE("code"),
	CONSTRAINT "buildings_id_campus" UNIQUE("id","campus_id")
);
--> statement-breakpoint
CREATE TABLE "campuses" (
	"id" uuid PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"name_en" text,
	"sort" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	CONSTRAINT "campuses_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "departments" (
	"id" uuid PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"name_en" text,
	"sort" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	CONSTRAINT "departments_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "email_outbox" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"send_after" timestamp with time zone NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"lease_until" timestamp with time zone,
	"last_error" text,
	"sent_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	CONSTRAINT "email_outbox_status" CHECK ("email_outbox"."status" in ('open', 'sending', 'retry', 'sent', 'failed', 'skipped'))
);
--> statement-breakpoint
CREATE TABLE "files" (
	"id" uuid PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"sha256" text NOT NULL,
	"width" integer NOT NULL,
	"height" integer NOT NULL,
	"bytes" integer NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT app_now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "instance" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"campus_tz" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	CONSTRAINT "instance_singleton" CHECK ("instance"."id")
);
--> statement-breakpoint
CREATE TABLE "job_runs" (
	"name" text PRIMARY KEY NOT NULL,
	"last_started_at" timestamp with time zone,
	"last_finished_at" timestamp with time zone,
	"last_status" text,
	"last_error" text,
	"runs" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "no_show_strikes" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"booking_id" uuid NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"voided" boolean DEFAULT false NOT NULL,
	"restriction_id" uuid,
	"created_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	CONSTRAINT "no_show_strikes_bookingId_unique" UNIQUE("booking_id")
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"type" text NOT NULL,
	"op_id" uuid NOT NULL,
	"payload" jsonb NOT NULL,
	"read_at" timestamp with time zone,
	"email_id" uuid,
	"created_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	CONSTRAINT "notifications_opId_userId_type_unique" UNIQUE("op_id","user_id","type")
);
--> statement-breakpoint
CREATE TABLE "rate_limits" (
	"key" text PRIMARY KEY NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"count" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reviews" (
	"booking_id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"room_id" uuid NOT NULL,
	"score" smallint NOT NULL,
	"body" text NOT NULL,
	"hidden" boolean DEFAULT false NOT NULL,
	"moderation_note" text,
	"moderated_by" uuid,
	"moderated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	CONSTRAINT "reviews_score" CHECK ("reviews"."score" between 1 and 5)
);
--> statement-breakpoint
CREATE TABLE "room_day_exceptions" (
	"room_id" uuid NOT NULL,
	"day" date NOT NULL,
	"slots" jsonb NOT NULL,
	"note" text DEFAULT '' NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	CONSTRAINT "room_day_exceptions_room_id_day_pk" PRIMARY KEY("room_id","day")
);
--> statement-breakpoint
CREATE TABLE "room_grants" (
	"room_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	CONSTRAINT "room_grants_room_id_user_id_pk" PRIMARY KEY("room_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "room_photos" (
	"room_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"position" integer NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	CONSTRAINT "room_photos_room_id_file_id_pk" PRIMARY KEY("room_id","file_id"),
	CONSTRAINT "room_photos_fileId_unique" UNIQUE("file_id")
);
--> statement-breakpoint
CREATE TABLE "room_tags" (
	"room_id" uuid NOT NULL,
	"tag_id" uuid NOT NULL,
	CONSTRAINT "room_tags_room_id_tag_id_pk" PRIMARY KEY("room_id","tag_id")
);
--> statement-breakpoint
CREATE TABLE "room_template_assignments" (
	"room_id" uuid NOT NULL,
	"effective_from" date NOT NULL,
	"template_id" uuid NOT NULL,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	CONSTRAINT "room_template_assignments_room_id_effective_from_pk" PRIMARY KEY("room_id","effective_from")
);
--> statement-breakpoint
CREATE TABLE "rooms" (
	"id" uuid PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"name_en" text,
	"campus_id" uuid NOT NULL,
	"building_id" uuid NOT NULL,
	"department_id" uuid NOT NULL,
	"floor" text,
	"capacity" integer NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"description_en" text,
	"photo_id" uuid,
	"enabled" boolean DEFAULT true NOT NULL,
	"qr_token" text NOT NULL,
	"schedule_version" bigint DEFAULT 0 NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"approval_mode" text DEFAULT 'manual' NOT NULL,
	"max_advance_days" integer DEFAULT 180,
	"min_lead_minutes" integer,
	"max_duration_minutes" integer,
	"max_active_bookings" integer,
	"department_only" boolean DEFAULT false NOT NULL,
	"checkin_mode" text DEFAULT 'none' NOT NULL,
	"checkin_open_before" integer DEFAULT 15 NOT NULL,
	"checkin_close_after" integer DEFAULT 15 NOT NULL,
	"created_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	CONSTRAINT "rooms_code_unique" UNIQUE("code"),
	CONSTRAINT "rooms_qrToken_unique" UNIQUE("qr_token"),
	CONSTRAINT "rooms_capacity" CHECK ("rooms"."capacity" between 1 and 100000),
	CONSTRAINT "rooms_approval_mode" CHECK ("rooms"."approval_mode" in ('manual', 'auto')),
	CONSTRAINT "rooms_checkin_mode" CHECK ("rooms"."checkin_mode" in ('none', 'app', 'qr')),
	CONSTRAINT "rooms_rules" CHECK (("rooms"."max_advance_days" is null or "rooms"."max_advance_days" between 0 and 3650)
        and ("rooms"."min_lead_minutes" is null or "rooms"."min_lead_minutes" between 0 and 43200)
        and ("rooms"."max_duration_minutes" is null or "rooms"."max_duration_minutes" between 1 and 1440)
        and ("rooms"."max_active_bookings" is null or "rooms"."max_active_bookings" between 1 and 10000)),
	CONSTRAINT "rooms_checkin_window" CHECK ("rooms"."checkin_open_before" between 0 and 1440 and "rooms"."checkin_close_after" between 1 and 1440)
);
--> statement-breakpoint
CREATE TABLE "sessions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"token_hash" text NOT NULL,
	"user_id" uuid NOT NULL,
	"csrf_token" text NOT NULL,
	"method" text NOT NULL,
	"id_token" text,
	"ip" "inet",
	"user_agent" text,
	"created_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "sessions_tokenHash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "settings" (
	"key" text PRIMARY KEY NOT NULL,
	"value" jsonb NOT NULL,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT app_now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tags" (
	"id" uuid PRIMARY KEY NOT NULL,
	"code" text NOT NULL,
	"name" text NOT NULL,
	"name_en" text,
	"sort" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	CONSTRAINT "tags_code_unique" UNIQUE("code")
);
--> statement-breakpoint
CREATE TABLE "terms" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"name_en" text,
	"first_day" date NOT NULL,
	"last_day" date NOT NULL,
	"created_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	CONSTRAINT "terms_range" CHECK ("terms"."first_day" <= "terms"."last_day")
);
--> statement-breakpoint
CREATE TABLE "time_templates" (
	"id" uuid PRIMARY KEY NOT NULL,
	"family_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"name" text NOT NULL,
	"name_en" text,
	"department_id" uuid,
	"weekly" jsonb NOT NULL,
	"archived_at" timestamp with time zone,
	"created_by" uuid,
	"created_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	CONSTRAINT "time_templates_familyId_version_unique" UNIQUE("family_id","version"),
	CONSTRAINT "time_templates_version" CHECK ("time_templates"."version" >= 1)
);
--> statement-breakpoint
CREATE TABLE "user_identities" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"subject" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	"last_seen_at" timestamp with time zone,
	CONSTRAINT "user_identities_provider_subject_unique" UNIQUE("provider","subject")
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY NOT NULL,
	"username" text NOT NULL,
	"name" text NOT NULL,
	"email" text,
	"phone" text,
	"department_id" uuid,
	"locale" text DEFAULT 'zh-CN' NOT NULL,
	"email_decisions" boolean DEFAULT true NOT NULL,
	"email_approvals" boolean DEFAULT true NOT NULL,
	"email_attendance" boolean DEFAULT true NOT NULL,
	"password_hash" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"source" text NOT NULL,
	"last_login_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT app_now() NOT NULL,
	CONSTRAINT "users_username_unique" UNIQUE("username"),
	CONSTRAINT "users_username_lower" CHECK ("users"."username" = lower("users"."username")),
	CONSTRAINT "users_locale" CHECK ("users"."locale" in ('zh-CN', 'en')),
	CONSTRAINT "users_source" CHECK ("users"."source" in ('sso', 'local', 'import', 'admin'))
);
--> statement-breakpoint
ALTER TABLE "admin_roles" ADD CONSTRAINT "admin_roles_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "admin_roles" ADD CONSTRAINT "admin_roles_department_id_departments_id_fk" FOREIGN KEY ("department_id") REFERENCES "public"."departments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "admin_roles" ADD CONSTRAINT "admin_roles_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_booking_id_bookings_id_fk" FOREIGN KEY ("booking_id") REFERENCES "public"."bookings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "attendance_events" ADD CONSTRAINT "attendance_events_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "booking_batches" ADD CONSTRAINT "booking_batches_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "booking_restrictions" ADD CONSTRAINT "booking_restrictions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "booking_restrictions" ADD CONSTRAINT "booking_restrictions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "booking_restrictions" ADD CONSTRAINT "booking_restrictions_lifted_by_users_id_fk" FOREIGN KEY ("lifted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_batch_id_booking_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."booking_batches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_room_id_rooms_id_fk" FOREIGN KEY ("room_id") REFERENCES "public"."rooms"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_decided_by_users_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "buildings" ADD CONSTRAINT "buildings_campus_id_campuses_id_fk" FOREIGN KEY ("campus_id") REFERENCES "public"."campuses"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "email_outbox" ADD CONSTRAINT "email_outbox_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "no_show_strikes" ADD CONSTRAINT "no_show_strikes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "no_show_strikes" ADD CONSTRAINT "no_show_strikes_booking_id_bookings_id_fk" FOREIGN KEY ("booking_id") REFERENCES "public"."bookings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "no_show_strikes" ADD CONSTRAINT "no_show_strikes_restriction_id_booking_restrictions_id_fk" FOREIGN KEY ("restriction_id") REFERENCES "public"."booking_restrictions"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_email_id_email_outbox_id_fk" FOREIGN KEY ("email_id") REFERENCES "public"."email_outbox"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_booking_id_bookings_id_fk" FOREIGN KEY ("booking_id") REFERENCES "public"."bookings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_room_id_rooms_id_fk" FOREIGN KEY ("room_id") REFERENCES "public"."rooms"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_moderated_by_users_id_fk" FOREIGN KEY ("moderated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_day_exceptions" ADD CONSTRAINT "room_day_exceptions_room_id_rooms_id_fk" FOREIGN KEY ("room_id") REFERENCES "public"."rooms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_day_exceptions" ADD CONSTRAINT "room_day_exceptions_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_grants" ADD CONSTRAINT "room_grants_room_id_rooms_id_fk" FOREIGN KEY ("room_id") REFERENCES "public"."rooms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_grants" ADD CONSTRAINT "room_grants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_grants" ADD CONSTRAINT "room_grants_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_photos" ADD CONSTRAINT "room_photos_room_id_rooms_id_fk" FOREIGN KEY ("room_id") REFERENCES "public"."rooms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_photos" ADD CONSTRAINT "room_photos_file_id_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."files"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_photos" ADD CONSTRAINT "room_photos_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_tags" ADD CONSTRAINT "room_tags_room_id_rooms_id_fk" FOREIGN KEY ("room_id") REFERENCES "public"."rooms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_tags" ADD CONSTRAINT "room_tags_tag_id_tags_id_fk" FOREIGN KEY ("tag_id") REFERENCES "public"."tags"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_template_assignments" ADD CONSTRAINT "room_template_assignments_room_id_rooms_id_fk" FOREIGN KEY ("room_id") REFERENCES "public"."rooms"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_template_assignments" ADD CONSTRAINT "room_template_assignments_template_id_time_templates_id_fk" FOREIGN KEY ("template_id") REFERENCES "public"."time_templates"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "room_template_assignments" ADD CONSTRAINT "room_template_assignments_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rooms" ADD CONSTRAINT "rooms_department_id_departments_id_fk" FOREIGN KEY ("department_id") REFERENCES "public"."departments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rooms" ADD CONSTRAINT "rooms_photo_id_files_id_fk" FOREIGN KEY ("photo_id") REFERENCES "public"."files"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rooms" ADD CONSTRAINT "rooms_building_campus_fk" FOREIGN KEY ("building_id","campus_id") REFERENCES "public"."buildings"("id","campus_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settings" ADD CONSTRAINT "settings_updated_by_users_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "time_templates" ADD CONSTRAINT "time_templates_department_id_departments_id_fk" FOREIGN KEY ("department_id") REFERENCES "public"."departments"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "time_templates" ADD CONSTRAINT "time_templates_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_identities" ADD CONSTRAINT "user_identities_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_department_id_departments_id_fk" FOREIGN KEY ("department_id") REFERENCES "public"."departments"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "admin_roles_department_id_index" ON "admin_roles" USING btree ("department_id");--> statement-breakpoint
CREATE INDEX "attendance_events_booking_id_index" ON "attendance_events" USING btree ("booking_id");--> statement-breakpoint
CREATE INDEX "audit_log_recent" ON "audit_log" USING btree ("created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "audit_log_room" ON "audit_log" USING btree ("room_id","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "audit_log_department" ON "audit_log" USING btree ("department_id","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "audit_log_actor" ON "audit_log" USING btree ("actor_id","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "auth_requests_expires_at_index" ON "auth_requests" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "booking_restrictions_user_id_ends_at_index" ON "booking_restrictions" USING btree ("user_id","ends_at");--> statement-breakpoint
CREATE INDEX "bookings_room_day_active" ON "bookings" USING btree ("room_id","day","start_min") WHERE "bookings"."status" in ('pending', 'approved');--> statement-breakpoint
CREATE INDEX "bookings_user_recent" ON "bookings" USING btree ("user_id","starts_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "bookings_user_room_active" ON "bookings" USING btree ("user_id","room_id","ends_at") WHERE "bookings"."status" in ('pending', 'approved');--> statement-breakpoint
CREATE INDEX "bookings_room_pending" ON "bookings" USING btree ("room_id","starts_at","id") WHERE "bookings"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "bookings_pending_start" ON "bookings" USING btree ("starts_at","id") WHERE "bookings"."status" = 'pending';--> statement-breakpoint
CREATE INDEX "bookings_checkin_due" ON "bookings" USING btree ("checkin_closes_at") WHERE "bookings"."status" = 'approved' and "bookings"."attendance" = 'expected';--> statement-breakpoint
CREATE INDEX "bookings_room_starts" ON "bookings" USING btree ("room_id","starts_at");--> statement-breakpoint
CREATE INDEX "bookings_recent" ON "bookings" USING btree ("starts_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "bookings_day_approved" ON "bookings" USING btree ("day","room_id","start_min","end_min") WHERE "bookings"."status" = 'approved';--> statement-breakpoint
CREATE INDEX "bookings_batch_id_index" ON "bookings" USING btree ("batch_id");--> statement-breakpoint
CREATE INDEX "buildings_campus_id_index" ON "buildings" USING btree ("campus_id");--> statement-breakpoint
CREATE UNIQUE INDEX "email_outbox_one_open" ON "email_outbox" USING btree ("user_id") WHERE "email_outbox"."status" = 'open';--> statement-breakpoint
CREATE INDEX "email_outbox_due" ON "email_outbox" USING btree ("send_after") WHERE "email_outbox"."status" in ('open', 'retry');--> statement-breakpoint
CREATE INDEX "email_outbox_leased" ON "email_outbox" USING btree ("lease_until") WHERE "email_outbox"."status" = 'sending';--> statement-breakpoint
CREATE INDEX "no_show_strikes_user_id_occurred_at_index" ON "no_show_strikes" USING btree ("user_id","occurred_at");--> statement-breakpoint
CREATE INDEX "no_show_strikes_restriction_id_index" ON "no_show_strikes" USING btree ("restriction_id");--> statement-breakpoint
CREATE INDEX "notifications_user_recent" ON "notifications" USING btree ("user_id","created_at" DESC NULLS FIRST,"id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "notifications_user_unread" ON "notifications" USING btree ("user_id") WHERE "notifications"."read_at" is null;--> statement-breakpoint
CREATE INDEX "notifications_email_id_index" ON "notifications" USING btree ("email_id");--> statement-breakpoint
CREATE INDEX "reviews_room_id_created_at_index" ON "reviews" USING btree ("room_id","created_at" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "reviews_recent" ON "reviews" USING btree ("created_at" DESC NULLS FIRST,"booking_id" DESC NULLS FIRST);--> statement-breakpoint
CREATE INDEX "room_grants_user_id_index" ON "room_grants" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "room_photos_room_id_position_index" ON "room_photos" USING btree ("room_id","position");--> statement-breakpoint
CREATE INDEX "room_tags_tag_id_index" ON "room_tags" USING btree ("tag_id");--> statement-breakpoint
CREATE INDEX "room_template_assignments_template_id_index" ON "room_template_assignments" USING btree ("template_id");--> statement-breakpoint
CREATE INDEX "rooms_department_id_index" ON "rooms" USING btree ("department_id");--> statement-breakpoint
CREATE INDEX "rooms_building_id_index" ON "rooms" USING btree ("building_id");--> statement-breakpoint
CREATE INDEX "rooms_campus_id_index" ON "rooms" USING btree ("campus_id");--> statement-breakpoint
CREATE INDEX "sessions_user_id_index" ON "sessions" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "sessions_expires_at_index" ON "sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "terms_first_day_index" ON "terms" USING btree ("first_day");--> statement-breakpoint
CREATE INDEX "time_templates_department_id_index" ON "time_templates" USING btree ("department_id");--> statement-breakpoint
CREATE INDEX "user_identities_user_id_index" ON "user_identities" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "users_department_id_index" ON "users" USING btree ("department_id");
--> statement-breakpoint

-- Invariants that Drizzle cannot express. Custom SQLSTATEs (class RM) are mapped to
-- API errors in src/db/errors.ts.

-- updated_at maintenance -----------------------------------------------------
CREATE FUNCTION touch_updated_at() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := app_now();
  RETURN NEW;
END $$;
--> statement-breakpoint
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['campuses', 'buildings', 'departments', 'tags', 'terms', 'users',
                           'rooms', 'bookings', 'reviews', 'email_outbox', 'settings'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()',
                   t || '_touch_updated_at', t);
  END LOOP;
END $$;
--> statement-breakpoint

-- Bookings: derived instants ---------------------------------------------------
-- starts_at / ends_at are derived from the campus wall time; the application never
-- writes them. Local times skipped by a DST transition are rejected (RM001).
CREATE FUNCTION bookings_derive_instants() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  zone text;
  local_start timestamp := NEW.day + make_interval(mins => NEW.start_min);
  local_end timestamp := NEW.day + make_interval(mins => NEW.end_min);
BEGIN
  SELECT campus_tz INTO STRICT zone FROM instance;
  NEW.starts_at := local_start AT TIME ZONE zone;
  NEW.ends_at := local_end AT TIME ZONE zone;
  IF (NEW.starts_at AT TIME ZONE zone) <> local_start
     OR (NEW.ends_at AT TIME ZONE zone) <> local_end THEN
    RAISE EXCEPTION 'local time % – % does not exist in %', local_start, local_end, zone
      USING ERRCODE = 'RM001';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER bookings_derive_instants BEFORE INSERT ON bookings
  FOR EACH ROW EXECUTE FUNCTION bookings_derive_instants();
--> statement-breakpoint

-- Bookings: immutable identity and status machine ------------------------------
--   pending  → approved | rejected | cancelled | expired
--   approved → cancelled | revoked
CREATE FUNCTION bookings_guard_update() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.id <> OLD.id OR NEW.batch_id <> OLD.batch_id OR NEW.user_id <> OLD.user_id
     OR NEW.room_id <> OLD.room_id OR NEW.day <> OLD.day OR NEW.start_min <> OLD.start_min
     OR NEW.end_min <> OLD.end_min OR NEW.starts_at <> OLD.starts_at
     OR NEW.ends_at <> OLD.ends_at OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'booking % identity columns are immutable', OLD.id USING ERRCODE = 'RM003';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'pending' AND NEW.status IN ('approved', 'rejected', 'cancelled', 'expired'))
    OR (OLD.status = 'approved' AND NEW.status IN ('cancelled', 'revoked'))
  ) THEN
    RAISE EXCEPTION 'booking % cannot go from % to %', OLD.id, OLD.status, NEW.status
      USING ERRCODE = 'RM002';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER bookings_guard_update BEFORE UPDATE ON bookings
  FOR EACH ROW EXECUTE FUNCTION bookings_guard_update();
--> statement-breakpoint
CREATE FUNCTION forbid_delete() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% rows are never deleted', TG_TABLE_NAME USING ERRCODE = 'RM006';
END $$;
--> statement-breakpoint
CREATE TRIGGER bookings_no_delete BEFORE DELETE ON bookings
  FOR EACH ROW EXECUTE FUNCTION forbid_delete();
--> statement-breakpoint

-- Backstop against double booking. The room row lock serialises writers, so this
-- should never fire; if it does, the API logs an invariant violation.
ALTER TABLE bookings ADD CONSTRAINT bookings_no_overlap
  EXCLUDE USING gist (room_id WITH =, day WITH =, int4range(start_min, end_min) WITH &&)
  WHERE (status = 'approved');
--> statement-breakpoint

-- Time templates: versions are immutable (only archived_at may change) -----------
CREATE FUNCTION time_templates_guard_update() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF (to_jsonb(NEW) - 'archived_at') <> (to_jsonb(OLD) - 'archived_at') THEN
    RAISE EXCEPTION 'template version % is immutable', OLD.id USING ERRCODE = 'RM005';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER time_templates_guard_update BEFORE UPDATE ON time_templates
  FOR EACH ROW EXECUTE FUNCTION time_templates_guard_update();
--> statement-breakpoint

-- Audit log: append-only; deletes only during an explicit retention purge --------
CREATE FUNCTION audit_log_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' AND current_setting('rooms.audit_purge', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'audit_log is append-only' USING ERRCODE = 'RM004';
END $$;
--> statement-breakpoint
CREATE TRIGGER audit_log_guard BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION audit_log_guard();
--> statement-breakpoint

-- Search ---------------------------------------------------------------------
CREATE INDEX users_search_trgm ON users
  USING gin ((username || ' ' || name) gin_trgm_ops);
--> statement-breakpoint
CREATE INDEX users_email_trgm ON users USING gin (email gin_trgm_ops);
--> statement-breakpoint
CREATE INDEX rooms_search_trgm ON rooms
  USING gin ((code || ' ' || name || ' ' || coalesce(name_en, '')) gin_trgm_ops);
