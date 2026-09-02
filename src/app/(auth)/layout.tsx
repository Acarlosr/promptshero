import { GradientBackground } from "@/components/ui/gradient-backgrounds";

export default function AuthLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <div className="relative min-h-screen flex items-center justify-center -mt-16 overflow-hidden">
      <GradientBackground />
      <div className="relative z-10 flex w-full justify-center">{children}</div>
    </div>
  );
}
