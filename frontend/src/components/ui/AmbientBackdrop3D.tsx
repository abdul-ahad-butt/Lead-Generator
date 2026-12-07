export const AmbientBackdrop3D = () => {
  return (
    <div
      aria-hidden="true"
      className="fixed inset-0 overflow-hidden pointer-events-none select-none z-0"
    >
      {/* Subtle 3D perspective architectural grid */}
      <div className="absolute inset-x-0 top-0 h-[72vh] opacity-65 perspective-grid-3d" />

      {/* Volumetric emerald & teal GPU-composited orbs */}
      <div className="animate-ambient-a absolute -top-28 -left-24 w-[28rem] h-[28rem] rounded-full bg-[#00ff9d]/[0.07] blur-[110px]" />
      <div className="animate-ambient-b absolute top-1/3 -right-28 w-[30rem] h-[30rem] rounded-full bg-teal-400/[0.06] blur-[120px]" />
      <div className="absolute bottom-0 inset-x-0 h-48 bg-gradient-to-t from-[#0B0F14] to-transparent" />
    </div>
  );
};
