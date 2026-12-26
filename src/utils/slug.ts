import { prisma } from '../lib/prisma.js';

/**
 * Converts an arbitrary string into a URL-safe lowercase ASCII slug.
 */
export function slugify(input: string): string {
  return input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Generates a unique company slug from a company name or preferred slug.
 */
export async function generateUniqueCompanySlug(
  nameOrSlug: string,
  excludeCompanyId?: string,
): Promise<string> {
  const base = slugify(nameOrSlug) || 'company';
  let candidate = base;
  let suffix = 2;

  while (true) {
    const existing = await prisma.company.findFirst({
      where: {
        slug: candidate,
        ...(excludeCompanyId ? { NOT: { id: excludeCompanyId } } : {}),
      },
      select: { id: true },
    });

    if (!existing) {
      return candidate;
    }

    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
}
