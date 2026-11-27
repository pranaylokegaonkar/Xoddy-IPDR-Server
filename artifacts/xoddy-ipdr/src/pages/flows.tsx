import { OldSearch } from "@/components/flows/old-search";
import { Redirect, useLocation } from "wouter";

export default function Flows() {
  const [location] = useLocation();
  if (location !== "/flows/old") return <Redirect to="/flows/old" replace />;

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden">
        <div className="flex flex-wrap items-end justify-between gap-4 px-8 pt-8 pb-4">
          <div>
            <h1 className="text-3xl font-bold tracking-tight font-sans">
              Old Search
            </h1>
            <p className="text-muted-foreground text-sm mt-1">
              Search compressed archives through a temporary, session-locked workspace.
            </p>
          </div>
        </div>
        <div className="flex-1 overflow-auto px-8 pb-8">
          <OldSearch />
        </div>
    </div>
  );
}
