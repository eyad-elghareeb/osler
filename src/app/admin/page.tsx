import { AdminHomeRedirect } from "@/components/osler/admin/admin-home-redirect";
import { RouteReady } from "@/components/osler/route-ready";

export default function AdminIndexPage() {
  return (
    <>
      <RouteReady />
      <AdminHomeRedirect />
    </>
  );
}
