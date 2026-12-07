CREATE TABLE "review_edit_attempts" (
	"booking_id" uuid NOT NULL,
	"editor_id" uuid NOT NULL,
	"sequence" integer NOT NULL,
	CONSTRAINT "review_edit_attempts_booking_id_editor_id_pk" PRIMARY KEY("booking_id","editor_id"),
	CONSTRAINT "review_edit_attempts_sequence" CHECK ("review_edit_attempts"."sequence" > 0)
);
--> statement-breakpoint
ALTER TABLE "review_edit_attempts" ADD CONSTRAINT "review_edit_attempts_booking_id_bookings_id_fk" FOREIGN KEY ("booking_id") REFERENCES "public"."bookings"("id") ON DELETE cascade ON UPDATE no action;