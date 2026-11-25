/** @type {import('next').NextConfig} */
const nextConfig = {
  experimental: {
    serverComponentsExternalPackages: ['@prisma/client', 'prisma'],
    // A-25: 엑셀 일괄 등록 요청(최대 3MB JSON)이 서버 액션 기본 본문 한도(1MB)에 걸려 모호한 오류가 나지 않도록 명시한다.
    serverActions: { bodySizeLimit: '4mb' },
  },
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: '*.supabase.co',
      },
    ],
  },
};

export default nextConfig;
