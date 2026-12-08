ALTER TABLE "files" ALTER COLUMN "width" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "files" ALTER COLUMN "height" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "booking_batches" ADD COLUMN "attachment_id" uuid;--> statement-breakpoint
ALTER TABLE "files" ADD COLUMN "name" text;--> statement-breakpoint
ALTER TABLE "booking_batches" ADD CONSTRAINT "booking_batches_attachment_id_files_id_fk" FOREIGN KEY ("attachment_id") REFERENCES "public"."files"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "booking_batches" ADD CONSTRAINT "booking_batches_attachmentId_unique" UNIQUE("attachment_id");--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_shape" CHECK (case when "files"."kind" = 'booking_attachment'
        then "files"."name" is not null and "files"."width" is null and "files"."height" is null
        else "files"."name" is null and "files"."width" is not null and "files"."height" is not null end);