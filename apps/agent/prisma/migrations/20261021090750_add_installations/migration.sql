-- CreateTable
CREATE TABLE "Installation" (
    "id" TEXT NOT NULL,
    "accountLogin" TEXT NOT NULL,

    CONSTRAINT "Installation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "_InstallationToUser" (
    "A" TEXT NOT NULL,
    "B" TEXT NOT NULL,

    CONSTRAINT "_InstallationToUser_AB_pkey" PRIMARY KEY ("A","B")
);

-- CreateIndex
CREATE INDEX "_InstallationToUser_B_index" ON "_InstallationToUser"("B");

-- AddForeignKey
ALTER TABLE "_InstallationToUser" ADD CONSTRAINT "_InstallationToUser_A_fkey" FOREIGN KEY ("A") REFERENCES "Installation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "_InstallationToUser" ADD CONSTRAINT "_InstallationToUser_B_fkey" FOREIGN KEY ("B") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
