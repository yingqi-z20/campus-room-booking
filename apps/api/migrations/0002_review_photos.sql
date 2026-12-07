CREATE TABLE "review_photos" (
	"booking_id" uuid NOT NULL,
	"file_id" uuid NOT NULL,
	"position" smallint NOT NULL,
	CONSTRAINT "review_photos_booking_id_position_pk" PRIMARY KEY("booking_id","position"),
	CONSTRAINT "review_photos_fileId_unique" UNIQUE("file_id"),
	CONSTRAINT "review_photos_position" CHECK ("review_photos"."position" between 0 and 2)
);
--> statement-breakpoint
ALTER TABLE "files" ADD COLUMN "pending_review_booking_id" uuid;--> statement-breakpoint
ALTER TABLE "files" ADD COLUMN "review_link_changed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "review_photos" ADD CONSTRAINT "review_photos_booking_id_reviews_booking_id_fk" FOREIGN KEY ("booking_id") REFERENCES "public"."reviews"("booking_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_photos" ADD CONSTRAINT "review_photos_file_id_files_id_fk" FOREIGN KEY ("file_id") REFERENCES "public"."files"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_pending_review_booking_id_bookings_id_fk" FOREIGN KEY ("pending_review_booking_id") REFERENCES "public"."bookings"("id") ON DELETE set null ON UPDATE no action;