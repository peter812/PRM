import { createContext, lazy, Suspense, useContext, useMemo, useState, type ReactNode } from "react";

const PersonDialog = lazy(() =>
  import("@/components/person-dialog").then((m) => ({ default: m.PersonDialog }))
);
const SocialAccountDialog = lazy(() =>
  import("@/components/social-account-dialog").then((m) => ({ default: m.SocialAccountDialog }))
);
const RelationshipDialog = lazy(() =>
  import("@/components/relationship-dialog").then((m) => ({ default: m.RelationshipDialog }))
);
const DailyNoteModal = lazy(() =>
  import("@/components/daily-note-modal").then((m) => ({ default: m.DailyNoteModal }))
);
const InteractionDialog = lazy(() =>
  import("@/components/interaction-dialog").then((m) => ({ default: m.InteractionDialog }))
);
const AddNoteDialog = lazy(() =>
  import("@/components/add-note-dialog").then((m) => ({ default: m.AddNoteDialog }))
);
const PhotoUploadDialog = lazy(() =>
  import("@/components/photo-upload-dialog").then((m) => ({ default: m.PhotoUploadDialog }))
);

export interface AddDialogHandlers {
  onAddPerson: () => void;
  onAddSocialAccount: () => void;
  onAddRelationship: () => void;
  onAddDailyNote: () => void;
  onAddInteraction: () => void;
  onAddNote: () => void;
  onAddPhoto: () => void;
}

const AddDialogContext = createContext<AddDialogHandlers | null>(null);

/** Provides global "add" dialog state, handlers, and lazy-mounted dialog portals. */
export function AddDialogProvider({ children }: { children: ReactNode }) {
  const [isAddPersonDialogOpen, setIsAddPersonDialogOpen] = useState(false);
  const [isAddSocialAccountDialogOpen, setIsAddSocialAccountDialogOpen] = useState(false);
  const [isAddRelationshipDialogOpen, setIsAddRelationshipDialogOpen] = useState(false);
  const [isAddDailyNoteDialogOpen, setIsAddDailyNoteDialogOpen] = useState(false);
  const [isAddInteractionDialogOpen, setIsAddInteractionDialogOpen] = useState(false);
  const [isAddNoteDialogOpen, setIsAddNoteDialogOpen] = useState(false);
  const [isAddPhotoDialogOpen, setIsAddPhotoDialogOpen] = useState(false);

  const handlers = useMemo<AddDialogHandlers>(
    () => ({
      onAddPerson: () => setIsAddPersonDialogOpen(true),
      onAddSocialAccount: () => setIsAddSocialAccountDialogOpen(true),
      onAddRelationship: () => setIsAddRelationshipDialogOpen(true),
      onAddDailyNote: () => setIsAddDailyNoteDialogOpen(true),
      onAddInteraction: () => setIsAddInteractionDialogOpen(true),
      onAddNote: () => setIsAddNoteDialogOpen(true),
      onAddPhoto: () => setIsAddPhotoDialogOpen(true),
    }),
    []
  );

  return (
    <AddDialogContext.Provider value={handlers}>
      {children}
      <Suspense fallback={null}>
        {isAddPersonDialogOpen && (
          <PersonDialog open={isAddPersonDialogOpen} onOpenChange={setIsAddPersonDialogOpen} />
        )}
        {isAddSocialAccountDialogOpen && (
          <SocialAccountDialog
            open={isAddSocialAccountDialogOpen}
            onOpenChange={setIsAddSocialAccountDialogOpen}
          />
        )}
        {isAddRelationshipDialogOpen && (
          <RelationshipDialog
            open={isAddRelationshipDialogOpen}
            onOpenChange={setIsAddRelationshipDialogOpen}
            personId=""
          />
        )}
        {isAddDailyNoteDialogOpen && (
          <DailyNoteModal
            open={isAddDailyNoteDialogOpen}
            onOpenChange={setIsAddDailyNoteDialogOpen}
          />
        )}
        {isAddInteractionDialogOpen && (
          <InteractionDialog
            open={isAddInteractionDialogOpen}
            onOpenChange={setIsAddInteractionDialogOpen}
          />
        )}
        {isAddNoteDialogOpen && (
          <AddNoteDialog
            open={isAddNoteDialogOpen}
            onOpenChange={setIsAddNoteDialogOpen}
            personId=""
          />
        )}
        {isAddPhotoDialogOpen && (
          <PhotoUploadDialog
            open={isAddPhotoDialogOpen}
            onClose={() => setIsAddPhotoDialogOpen(false)}
          />
        )}
      </Suspense>
    </AddDialogContext.Provider>
  );
}

/** Returns callbacks to open any of the global "add" dialogs. */
export function useAddDialogs(): AddDialogHandlers {
  const ctx = useContext(AddDialogContext);
  if (!ctx) {
    throw new Error("useAddDialogs must be used within AddDialogProvider");
  }
  return ctx;
}
