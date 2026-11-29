import type { Metadata } from "next";
import { getCachedSession as auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { cacheQuery, CACHE_TAGS } from "@/lib/cache";
import CourseCatalog from "@/components/courses/CourseCatalog";
import PaymentToast from "@/components/courses/PaymentToast";
import { offerableSchemeCodes } from "@/lib/truvera-governance";

export const metadata: Metadata = { title: "Courses" };

export default async function CoursesPage({
  searchParams,
}: {
  searchParams: Promise<{ payment?: string }>;
}) {
  const { payment } = await searchParams;
  const session = await auth();

  const [allCourses, enrolments] = await Promise.all([
    cacheQuery(
      () => db.course.findMany({
        where: { status: "PUBLISHED" },
        include: {
          scheme: { select: { name: true, code: true } },
          creator: { select: { firstName: true, lastName: true } },
          _count: { select: { enrolments: true } },
        },
        orderBy: { publishedAt: "desc" },
      }),
      ["published-courses"],
      [CACHE_TAGS.course],
      120,
    ),
    session?.user
      ? cacheQuery(
          () => db.enrolment.findMany({
            where: { userId: session.user.id },
            select: { courseId: true, progress: true, status: true },
          }),
          [`user-enrolments-${session.user.id}`],
          [CACHE_TAGS.course],
          30,
        )
      : Promise.resolve([]),
  ]);

  // Only courses whose scheme the certification body has approved are offered (everything is, until TRUVERA_ENFORCE=true).
  // Read live, outside the cached course query, so an approval or a retirement shows at once.
  const offerable = await offerableSchemeCodes();
  const courses = offerable ? allCourses.filter((c) => !c.scheme || offerable.has(c.scheme.code)) : allCourses;

  const enrolmentMap = Object.fromEntries(
    enrolments.map((e) => [e.courseId, { progress: e.progress, status: e.status }])
  );

  return (
    <>
      {payment && <PaymentToast status={payment} />}
      <CourseCatalog courses={courses} enrolmentMap={enrolmentMap} />
    </>
  );
}
